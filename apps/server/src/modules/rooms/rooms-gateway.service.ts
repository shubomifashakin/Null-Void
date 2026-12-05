import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';

import * as cookie from 'cookie';

import { isUUID } from 'class-validator';

import { Queue } from 'bullmq';

import { RemoteSocket, Server, Socket } from 'socket.io';

import {
  InputJsonValue,
  PrismaClientKnownRequestError,
} from '@prisma/client/runtime/client';

import {
  CircleEventDto,
  DrawEventPayload,
  LineEventDto,
  PolygonEventDto,
} from './dtos/draw-event.dto';
import { PromoteDto } from './dtos/promote.dto';
import { MouseMoveDto } from './dtos/mouse-move.dto';
import { UpdateRoomDto } from './dtos/update-room.dto';

import { BinaryEncodingService } from '../../core/binary-encoding/binary-encoding.service';

import {
  IDLE_SNAPSHOT_QUEUE,
  MAX_NUMBER_OF_DRAW_EVENTS,
  WS_ERROR_CODES,
  WS_EVENTS,
} from './utils/constants';
import {
  makeLockKey,
  makeRoomCacheKey,
  makeRoomDrawEventsCacheKey,
  makeRoomSnapshotCacheKey,
  makeRoomsUsersCacheKey,
  makeRoomUsersIdCacheKey,
} from './utils/fns';

import { FnResult, makeError } from '../../types/fnResult';

import { DAYS_1, MINUTES_5_MS } from '../../common/constants';

import { DrawEvent } from '../../core/protos/draw_event';
import { DatabaseService } from '../../core/database/database.service';
import { AppConfigService } from '../../core/app-config/app-config.service';
import { QueueRedisService } from '../../core/queue-redis/queue-redis.service';
import {
  RoomErrorPayload,
  RoomInfoPayload,
  RoomNotificationPayload,
  RoomReadyPayload,
  UndoDrawPayload,
  UserDisconnectedPayload,
  UserInfoPayload,
  UserJoinedPayload,
  UserListPayload,
  UserMovePayload,
  UserPromotedPayload,
} from '@null-void/shared';
import { recordRoomError, roomsTracer } from '../../telemetry';
import { SpanStatusCode, type Span } from '@opentelemetry/api';

type UserData = UserInfoPayload;

function markSpanError(span: Span, error: unknown) {
  span.recordException(
    error instanceof Error ? error : new Error(String(error)),
  );
  span.setStatus({ code: SpanStatusCode.ERROR });
}

@Injectable()
export class RoomsGatewayService {
  private readonly logger = new Logger(RoomsGatewayService.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly queueRedisService: QueueRedisService,
    private readonly databaseService: DatabaseService,
    private readonly binaryEncodingService: BinaryEncodingService,
    @InjectQueue(IDLE_SNAPSHOT_QUEUE)
    private readonly idleSnapshotsQueue: Queue,
    private readonly configService: AppConfigService,
  ) {}

  async handleDraw(
    client: Socket,
    data: PolygonEventDto | LineEventDto | CircleEventDto,
  ) {
    await roomsTracer.startActiveSpan('room.draw.process', async (span) => {
      const roomId = client.handshake.query?.roomId as string;

      try {
        const clientInfo = client.data as UserData;

        if (!this.validateSocketState(client, roomId, clientInfo?.userId)) {
          return;
        }

        const roomDrawEventsCacheKey = makeRoomDrawEventsCacheKey(roomId);
        const appendedToDrawEventList =
          await this.queueRedisService.hSetInCache(
            roomDrawEventsCacheKey,
            data.id,
            data,
            DAYS_1,
          );

        //if failed to append to draw events list, send undo event back
        if (!appendedToDrawEventList.success) {
          this.logger.error({
            message: `Failed to append draw event to draw events list for room:${roomId}`,
            error: appendedToDrawEventList.error,
          });

          markSpanError(span, appendedToDrawEventList.error);

          recordRoomError('draw', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

          client.emit(WS_EVENTS.ROOM_ERROR, {
            code: WS_ERROR_CODES.INTERNAL_SERVER_ERROR,
            message: 'Failed to draw',
          } satisfies RoomErrorPayload);

          return client.emit(WS_EVENTS.ROOM_UNDO_DRAW, {
            code: WS_ERROR_CODES.INTERNAL_SERVER_ERROR,
            id: data.id,
          } satisfies UndoDrawPayload);
        }

        client.to(roomId).emit(WS_EVENTS.USER_DRAW, {
          ...data,
          userId: clientInfo.userId,
        } satisfies DrawEventPayload & { userId: string });

        //reschedule idle snapshot job
        const rescheduleIdleSnapshotJob = await this.rescheduleIdleSnapshotJob(
          roomId,
          roomDrawEventsCacheKey,
        );

        if (!rescheduleIdleSnapshotJob.success) {
          this.logger.error({
            message: `Failed to reschedule idle snapshot job for room ${roomId}`,
            error: rescheduleIdleSnapshotJob.error,
          });

          markSpanError(span, rescheduleIdleSnapshotJob.error);
        }

        //get the current length of pending draw events
        const totalNumberOfDrawEvents =
          await this.queueRedisService.hLenFromCache(roomDrawEventsCacheKey);

        if (!totalNumberOfDrawEvents.success) {
          markSpanError(span, totalNumberOfDrawEvents.error);

          return this.logger.error({
            message: `Failed to get total number of draw events for room ${roomId}`,
            error: totalNumberOfDrawEvents.error,
          });
        }

        //if the total pending draw events is less than the max pending draw events allowed, do not snapshot
        if (totalNumberOfDrawEvents.data < MAX_NUMBER_OF_DRAW_EVENTS) return;

        //acquire lock on draw events for the room
        const acquiredLock = await this.queueRedisService.setInCache(
          makeLockKey(roomDrawEventsCacheKey),
          'locked',
          this.configService.LOCK_TTL.data!,
          'NX',
        );

        if (!acquiredLock.success) {
          markSpanError(span, acquiredLock.error);

          return this.logger.error({
            message: `Failed to acquire lock on draw events for room ${roomId}`,
            error: acquiredLock.error,
          });
        }

        if (!acquiredLock.data) {
          return this.logger.debug({
            message: `Lock already acquired for room ${roomId}`,
          });
        }

        //get all pending draw events
        const allPendingDrawEvents =
          await this.queueRedisService.hGetAllFromCache<DrawEvent>(
            roomDrawEventsCacheKey,
          );

        if (!allPendingDrawEvents.success) {
          markSpanError(span, allPendingDrawEvents.error);

          return this.logger.error({
            message: `Failed to get all currently pending draw events for room ${roomId}`,
            error: allPendingDrawEvents.error,
          });
        }

        const arrayOfPendingDrawEvents = Object.values(
          allPendingDrawEvents.data,
        );

        const lastCanvasSnapshot = await this.getLatestSnapshot(roomId);

        if (!lastCanvasSnapshot.success) {
          markSpanError(span, lastCanvasSnapshot.error);

          return this.logger.error({
            message: `Failed to get latest snapshot for room ${roomId}`,
            error: lastCanvasSnapshot.error,
          });
        }

        //append to existing canvas snapshot if not empty
        const allEvents = roomsTracer.startActiveSpan(
          'room.snapshot.merge',
          (mergeSpan) => {
            try {
              const allEvents = this.mergeSnapshotsWithPendingEvents(
                lastCanvasSnapshot.data,
                arrayOfPendingDrawEvents,
              );

              return allEvents;
            } catch (error) {
              markSpanError(mergeSpan, error);
              throw error;
            } finally {
              mergeSpan.end();
            }
          },
        );

        this.logger.debug({
          message: `Merged ${arrayOfPendingDrawEvents.length} draw events with latest snapshot for room ${roomId}`,
        });

        const snapshotCreated = await this.encodeSnapshot(
          roomId,
          allEvents,
          Date.now(),
        );

        if (!snapshotCreated.success) {
          markSpanError(span, snapshotCreated.error);

          return this.logger.error({
            message: `Failed to create snapshot for room ${roomId}`,
            error: snapshotCreated.error,
          });
        }

        this.logger.debug({
          message: `Created snapshot for room ${roomId}`,
        });

        await this.databaseService.snapshots.create({
          data: {
            room_id: roomId,
            payload: allEvents as unknown as InputJsonValue,
            timestamp: new Date(),
          },
        });

        // only remove the events that went into this snapshot.
        // draw events that came in after the pending events have been read
        // stay pending until the next batch
        const deletedPendingEventsFromCache =
          await this.queueRedisService.hDeleteFieldsFromCache(
            roomDrawEventsCacheKey,
            Object.keys(allPendingDrawEvents.data),
          );

        if (!deletedPendingEventsFromCache.success) {
          markSpanError(span, deletedPendingEventsFromCache.error);

          this.logger.error({
            message: `Failed to delete pending draw events from cache for room ${roomId}`,
            error: deletedPendingEventsFromCache.error,
          });
        }

        const removedIdleSnapshot = await this.removeIdleSnapshotJob(roomId);

        if (!removedIdleSnapshot.success) {
          markSpanError(span, removedIdleSnapshot.error);

          this.logger.warn({
            message: `Failed to remove idle snapshot job for room ${roomId}`,
            error: removedIdleSnapshot.error,
          });
        }

        const unlocked = await this.queueRedisService.deleteFromCache(
          makeLockKey(roomDrawEventsCacheKey),
        );

        if (!unlocked.success) {
          markSpanError(span, unlocked.error);

          recordRoomError('draw', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

          this.logger.error({
            message: `Failed to remove lock on draw events for room ${roomId}`,
            error: unlocked.error,
          });
        }
      } catch (error: unknown) {
        markSpanError(span, error);

        recordRoomError('draw', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

        this.logger.error({
          message: 'Failed to handle draw event',
          error,
        });
      } finally {
        span.end();
      }
    });
  }

  async handleConnection(client: Socket) {
    const roomId = client.handshake.query?.roomId as string;

    await roomsTracer.startActiveSpan(
      'room.connection.establish',
      async (span) => {
        try {
          if (!roomId) {
            this.logger.warn({
              message: `roomId is not specified`,
            });

            return client.disconnect(true);
          }

          const isValidRoomId = isUUID(roomId, 4);

          if (!isValidRoomId) {
            this.logger.warn({
              message: `User tried joining invalid room:${roomId}`,
            });

            return client.disconnect(true);
          }

          const cookies = client.handshake.headers.cookie;

          if (!cookies) {
            recordRoomError('connect', WS_ERROR_CODES.UNAUTHORIZED);

            this.logger.debug({
              message: 'No cookies found disconnecting',
            });

            return client.disconnect(true);
          }

          const accessToken = this.getAccessTokenFromCookies(client);

          if (!accessToken) {
            recordRoomError('connect', WS_ERROR_CODES.UNAUTHORIZED);

            this.logger.debug({
              message: 'No access token found disconnecting',
            });

            return client.disconnect(true);
          }

          const {
            data: userInfo,
            success,
            error: accessTokenError,
          } = await this.extractUserInfoFromAccessToken(accessToken);

          if (!success) {
            this.logger.debug({
              error: accessTokenError,
              message: 'Failed to extract user info from access token',
            });
          }

          if (!success || !userInfo) return client.disconnect(true);

          const userIsMember = await this.databaseService.roomMember.findUnique(
            {
              where: {
                room_id_user_id: { room_id: roomId, user_id: userInfo.userId },
              },
              select: {
                user: {
                  select: {
                    name: true,
                    picture: true,
                  },
                },
                room: {
                  select: {
                    name: true,
                    description: true,
                  },
                },
                role: true,
              },
            },
          );

          if (!userIsMember) {
            this.logger.warn({
              message: `User ${userInfo.userId} tried to join room ${roomId} but is not a member`,
            });

            return client.disconnect(true);
          }

          const usersCurrentlyInRoom = await roomsTracer.startActiveSpan(
            'room.active_users.fetch',
            async (activeUsersSpan) => {
              try {
                const usersCurrentlyInRoom =
                  await this.getAllCurrentlyActiveUsersInRoom(roomId);

                if (!usersCurrentlyInRoom.success) {
                  markSpanError(activeUsersSpan, usersCurrentlyInRoom.error);
                }

                return usersCurrentlyInRoom;
              } catch (error) {
                markSpanError(activeUsersSpan, error);
                throw error;
              } finally {
                activeUsersSpan.end();
              }
            },
          );

          if (!usersCurrentlyInRoom.success) {
            markSpanError(span, usersCurrentlyInRoom.error);
            recordRoomError('connect', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

            this.logger.error({
              message: `Failed to get users in room ${roomId}`,
              error: usersCurrentlyInRoom.error,
            });

            return client.disconnect(true);
          }

          await client.join(roomId);

          const joinedAt = Date.now();
          const connectedUserInfo: UserInfoPayload = {
            userId: userInfo.userId,
            role: userIsMember.role,
            name: userIsMember.user.name,
            picture: userIsMember.user.picture,
            joinedAt: new Date(joinedAt),
          };

          client.data = connectedUserInfo;

          const addedUserToCurrentlyActiveUsers =
            await this.addUserToCurrentlyActiveUsersList(
              roomId,
              client.data as UserData,
            );

          if (!addedUserToCurrentlyActiveUsers.success) {
            markSpanError(span, addedUserToCurrentlyActiveUsers.error);

            this.logger.error({
              message: `Failed to add user ${userInfo.userId} to currently active users list`,
              error: addedUserToCurrentlyActiveUsers.error,
            });

            return client.disconnect(true);
          }

          //send the room info to the user
          client.emit(WS_EVENTS.ROOM_INFO, {
            name: userIsMember.room.name,
            description: userIsMember.room.description,
          } satisfies RoomInfoPayload);

          //send the users own info in the room tot the user
          client.emit(WS_EVENTS.USER_INFO, {
            name: userIsMember.user.name,
            role: userIsMember.role,
            userId: userInfo.userId,
            picture: userIsMember.user.picture,
            joinedAt: new Date(joinedAt),
          } satisfies UserInfoPayload);

          this.logger.debug({
            message: `User ${userInfo.userId} joined room ${roomId}`,
          });

          //inform previous users that a new user joined
          client.to(roomId).emit(WS_EVENTS.USER_JOINED, {
            name: userIsMember.user.name,
            role: userIsMember.role,
            userId: userInfo.userId,
            picture: userIsMember.user.picture,
            joinedAt: new Date(),
          } satisfies UserJoinedPayload);

          //send the previous users in the room to the newly connected client
          client.emit(WS_EVENTS.USER_LIST, {
            users: usersCurrentlyInRoom.data,
          } satisfies UserListPayload);

          const roomDrawEventsCacheKey = makeRoomDrawEventsCacheKey(roomId);
          const allPendingDrawEvents =
            await this.queueRedisService.hGetAllFromCache<DrawEvent>(
              roomDrawEventsCacheKey,
            );

          if (!allPendingDrawEvents.success) {
            markSpanError(span, allPendingDrawEvents.error);

            this.logger.error({
              message: `Failed to get pending draw events for room ${roomId}`,
              error: allPendingDrawEvents.error,
            });

            return client.disconnect(true);
          }

          const drawEventsThatHappenedRightBeforeUserJoined = Object.values(
            allPendingDrawEvents.data,
          ).filter((value) => {
            return Number(value.timestamp) < joinedAt;
          });

          const snapshot = await this.getLatestSnapshot(roomId);

          if (!snapshot.success) {
            markSpanError(span, snapshot.error);

            this.logger.error({
              message: `Failed to get canvas snapshot for room ${roomId}`,
              error: snapshot.error,
            });

            return client.disconnect(true);
          }

          const mergedSnapShotsAndPendingEvents = roomsTracer.startActiveSpan(
            'room.snapshot.merge',
            (mergeSpan) => {
              try {
                const mergedSnapShotsAndPendingEvents =
                  this.mergeSnapshotsWithPendingEvents(
                    snapshot.data,
                    drawEventsThatHappenedRightBeforeUserJoined,
                  );

                return mergedSnapShotsAndPendingEvents;
              } catch (error) {
                markSpanError(mergeSpan, error);
                throw error;
              } finally {
                mergeSpan.end();
              }
            },
          );

          //send the current canvas state to the newly connected client
          client.emit(WS_EVENTS.CANVAS_STATE, {
            state: mergedSnapShotsAndPendingEvents,
          });

          client.emit(WS_EVENTS.ROOM_READY, {
            ready: true,
            timestamp: Date.now(),
            roomId,
          } satisfies RoomReadyPayload);
        } catch (error: unknown) {
          markSpanError(span, error);

          recordRoomError('connect', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

          this.logger.error({
            message: 'Error handling connection',
            error,
          });

          return client.disconnect(true);
        } finally {
          span.end();
        }
      },
    );
  }

  async handleUpdateRoomInfo(
    server: Server,
    client: Socket,
    dto: UpdateRoomDto,
  ) {
    await roomsTracer.startActiveSpan('room.info.update', async (span) => {
      const roomId = client.handshake.query?.roomId as string;
      try {
        const clientInfo = client.data as UserData;

        if (!this.validateSocketState(client, roomId, clientInfo?.userId)) {
          return;
        }

        if (!dto.description && !dto.name) {
          this.logger.debug({
            message: 'Update room info payload was empty',
          });

          return;
        }

        const updatedRoomInfo = await this.databaseService.room.update({
          where: { id: roomId },
          data: dto,
          select: {
            name: true,
            description: true,
          },
        });

        const cacheInvalidated = await this.queueRedisService.deleteFromCache(
          makeRoomCacheKey(roomId),
        );

        if (!cacheInvalidated.success) {
          markSpanError(span, cacheInvalidated.error);

          this.logger.error({
            message: `Failed to invalidate cache for room ${roomId}`,
            error: cacheInvalidated.error,
          });
        }

        server.to(roomId).emit(WS_EVENTS.ROOM_INFO, {
          ...updatedRoomInfo,
        } satisfies RoomInfoPayload);
      } catch (error: unknown) {
        markSpanError(span, error);
        recordRoomError(
          'update_room_info',
          WS_ERROR_CODES.INTERNAL_SERVER_ERROR,
        );

        this.logger.error({
          message: 'Error updating room info',
          error,
        });

        client.emit(WS_EVENTS.ROOM_ERROR, {
          message: 'Failed to update room info',
          code: WS_ERROR_CODES.INTERNAL_SERVER_ERROR,
        } satisfies RoomErrorPayload);
      } finally {
        span.end();
      }
    });
  }

  async handleDisconnect(client: Socket) {
    const roomId = client.handshake.query?.roomId as string;

    await roomsTracer.startActiveSpan('room.connection.close', async (span) => {
      try {
        const clientInfo = client.data as UserData;

        if (!roomId || !clientInfo.userId) return;

        const { success, error } = await this.removeUserFromCurrentlyActiveList(
          roomId,
          clientInfo.userId,
        );

        if (!success) {
          markSpanError(span, error);

          this.logger.error({
            message: `Failed to remove user ${clientInfo.userId} from currently active list for room ${roomId}`,
            error,
          });
        }

        //send a message to other connected users that the user disconnected
        client.to(roomId).emit(WS_EVENTS.USER_DISCONNECTED, {
          userId: clientInfo.userId,
        } satisfies UserDisconnectedPayload);
      } catch (error: unknown) {
        markSpanError(span, error);

        recordRoomError('disconnect', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

        this.logger.error({
          message: 'Error handling disconnection',
          error,
        });
      } finally {
        span.end();
      }
    });
  }

  async handleRemove(server: Server, client: Socket, userId: string) {
    await roomsTracer.startActiveSpan('room.member.remove', async (span) => {
      const roomId = client.handshake.query?.roomId as string;
      const clientInfo = client.data as UserData;

      try {
        if (!this.validateSocketState(client, roomId, clientInfo?.userId)) {
          return;
        }

        if (userId === clientInfo.userId) {
          this.logger.debug({ message: 'User tried removing themself' });

          return client.emit(WS_EVENTS.ROOM_ERROR, {
            message: 'Cannot remove yourself',
            code: WS_ERROR_CODES.BAD_REQUEST,
          } satisfies RoomErrorPayload);
        }

        const socketOfUserToBeRemoved = await this.getUserSocket(
          server,
          userId,
          roomId,
        );

        if (!socketOfUserToBeRemoved.success) {
          this.logger.error({
            message: `Failed to get socket for user ${userId} in room ${roomId}`,
            error: socketOfUserToBeRemoved.error,
          });

          throw socketOfUserToBeRemoved.error;
        }

        const userToRemoveExistsInRoom =
          await this.databaseService.roomMember.findUnique({
            where: { room_id_user_id: { room_id: roomId, user_id: userId } },
          });

        if (!userToRemoveExistsInRoom && socketOfUserToBeRemoved.data) {
          this.logger.warn({
            message: `user:${userId} was in room:${roomId} but was not a room member`,
          });

          socketOfUserToBeRemoved.data.disconnect(true);

          return;
        }

        await this.databaseService.$transaction(async (tx) => {
          await tx.roomMember.delete({
            where: {
              room_id_user_id: {
                room_id: roomId,
                user_id: userId,
              },
            },
          });

          const { success, error } =
            await this.removeUserFromCurrentlyActiveList(roomId, userId);

          if (!success) {
            this.logger.error({
              message: `Failed to remove user:${userId} from currently active list for room:${roomId}`,
              error,
            });

            throw error;
          }
        });

        if (!socketOfUserToBeRemoved.data) return;

        const usersInfo = socketOfUserToBeRemoved.data.data;

        socketOfUserToBeRemoved.data.emit(WS_EVENTS.ROOM_NOTIFICATION, {
          message: 'You were removed from the room',
        } satisfies RoomNotificationPayload);

        //disconnect that user, triggers disconnect block
        socketOfUserToBeRemoved.data.disconnect(true);

        //inform everyone that the user was removed
        if (usersInfo?.name) {
          server.to(roomId).emit(WS_EVENTS.ROOM_NOTIFICATION, {
            message: `${usersInfo.name} was removed`,
          } satisfies RoomNotificationPayload);
        }
      } catch (error: unknown) {
        markSpanError(span, error);

        recordRoomError('remove_user', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

        this.logger.error({
          message: `Failed to remove user:${userId} from room:${roomId}`,
          error,
        });

        client.emit(WS_EVENTS.ROOM_ERROR, {
          message: 'Failed to remove user',
          code: WS_ERROR_CODES.INTERNAL_SERVER_ERROR,
        } satisfies RoomErrorPayload);
      } finally {
        span.end();
      }
    });
  }

  async handleLeave(client: Socket) {
    await roomsTracer.startActiveSpan('room.member.leave', async (span) => {
      const roomId = client.handshake.query?.roomId as string;
      try {
        const clientInfo = client.data as UserData;

        if (!this.validateSocketState(client, roomId, clientInfo?.userId)) {
          return;
        }

        await this.databaseService.roomMember
          .delete({
            where: {
              room_id_user_id: {
                room_id: roomId,
                user_id: clientInfo.userId,
              },
            },
          })
          .catch((error) => {
            if (error instanceof PrismaClientKnownRequestError) {
              if (error.code === 'P2025') {
                this.logger.warn({
                  message: `User:${clientInfo.userId} was in room:${roomId} but was not a room member`,
                });

                return client.disconnect(true);
              }
            }

            throw error;
          });

        client.to(roomId).emit(WS_EVENTS.ROOM_NOTIFICATION, {
          message: `${clientInfo.name} left`,
        } satisfies RoomNotificationPayload);

        client.disconnect(true);
      } catch (error: unknown) {
        markSpanError(span, error);

        recordRoomError('leave', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

        client.emit(WS_EVENTS.ROOM_ERROR, {
          message: 'Failed to leave room',
          code: WS_ERROR_CODES.INTERNAL_SERVER_ERROR,
        } satisfies RoomErrorPayload);

        this.logger.error({
          message: 'Failed to leave room',
          error,
        });
      } finally {
        span.end();
      }
    });
  }

  async handlePromote(server: Server, client: Socket, dto: PromoteDto) {
    await roomsTracer.startActiveSpan('room.member.promote', async (span) => {
      const roomId = client.handshake.query?.roomId as string;

      try {
        const clientInfo = client.data as UserData;

        if (!this.validateSocketState(client, roomId, clientInfo?.userId)) {
          return;
        }

        const usersSocket = await this.getUserSocket(
          server,
          dto.userId,
          roomId,
        );

        if (!usersSocket.success) {
          throw usersSocket.error;
        }

        if (!usersSocket.data) {
          throw new Error('User is not currently in room');
        }

        let promotedUsersName = usersSocket.data.data.name;

        await this.databaseService.$transaction(async (tx) => {
          await tx.roomMember.update({
            where: {
              room_id_user_id: {
                room_id: roomId,
                user_id: dto.userId,
              },
            },
            data: {
              role: dto.role,
            },
          });

          const userIsActive = await this.getUserFromCurrentlyActiveList(
            roomId,
            dto.userId,
          );

          if (!userIsActive.success) {
            throw userIsActive.error;
          }

          if (!userIsActive.data) return;

          const updated = await this.addUserToCurrentlyActiveUsersList(roomId, {
            ...userIsActive.data,
            role: dto.role,
          });

          if (!updated.success) {
            throw updated.error;
          }

          if (!usersSocket.data) return;

          usersSocket.data.data.role = dto.role;

          promotedUsersName = usersSocket.data.data.name;

          usersSocket.data.emit(WS_EVENTS.USER_INFO, {
            ...usersSocket.data.data,
          } satisfies UserInfoPayload);
        });

        server.to(roomId).emit(WS_EVENTS.USER_PROMOTED, {
          role: dto.role,
          userId: dto.userId,
        } satisfies UserPromotedPayload);

        server.to(roomId).emit(WS_EVENTS.ROOM_NOTIFICATION, {
          message: `${clientInfo.name} promoted ${promotedUsersName} to ${dto.role}`,
        } satisfies RoomNotificationPayload);
      } catch (error: unknown) {
        markSpanError(span, error);

        recordRoomError('promote_user', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

        this.logger.error({
          message: 'Failed to promote user',
          error,
        });

        if (error instanceof PrismaClientKnownRequestError) {
          if (error.code === 'P2025') {
            client.emit(WS_EVENTS.ROOM_ERROR, {
              message: 'User not found',
              code: WS_ERROR_CODES.NOT_FOUND,
            } satisfies RoomErrorPayload);

            return;
          }
        }

        client.emit(WS_EVENTS.ROOM_ERROR, {
          message: 'Failed to promote user',
          code: WS_ERROR_CODES.INTERNAL_SERVER_ERROR,
        } satisfies RoomErrorPayload);
      } finally {
        span.end();
      }
    });
  }

  handleUserMove(client: Socket, dto: MouseMoveDto) {
    return roomsTracer.startActiveSpan('room.user.move', (span) => {
      const roomId = client.handshake.query.roomId as string;
      try {
        const clientInfo = client.data as UserData;

        if (!this.validateSocketState(client, roomId, clientInfo?.userId)) {
          return;
        }

        client.to(roomId).emit(WS_EVENTS.USER_MOVE, {
          ...dto,
          userId: clientInfo.userId,
        } satisfies UserMovePayload);
      } catch (error: unknown) {
        markSpanError(span, error);
        recordRoomError('move_user', WS_ERROR_CODES.INTERNAL_SERVER_ERROR);

        this.logger.error({
          message: 'Failed to handle user move',
          error,
        });
      } finally {
        span.end();
      }
    });
  }

  private async rescheduleIdleSnapshotJob(
    roomId: string,
    roomEventsKey: string,
  ): Promise<FnResult<void>> {
    try {
      const removed = await this.removeIdleSnapshotJob(roomId);

      if (!removed.success) {
        throw removed.error;
      }

      await this.idleSnapshotsQueue.add(
        'idle-snapshots',
        { roomEventsKey, roomId },
        { jobId: roomId, delay: MINUTES_5_MS },
      );

      return { success: true, error: null, data: void 0 };
    } catch (error) {
      return { success: false, error: makeError(error), data: null };
    }
  }

  private async removeIdleSnapshotJob(roomId: string): Promise<FnResult<void>> {
    try {
      await this.idleSnapshotsQueue.remove(roomId, { removeChildren: true });

      return { success: true, error: null, data: void 0 };
    } catch (error) {
      return { success: false, error: makeError(error), data: null };
    }
  }

  private validateSocketState(
    client: Socket,
    roomId?: string,
    userId?: string,
  ): boolean {
    if (!roomId || !userId) {
      const errorMessage = !roomId
        ? 'Room ID not found in handshake query'
        : 'User ID not found in client data';

      this.logger.warn({ message: errorMessage });

      client.disconnect(true);

      return false;
    }
    return true;
  }

  private async encodeSnapshot(
    roomId: string,
    events: DrawEvent[],
    timestamp: number,
  ) {
    const encoded = this.binaryEncodingService.encode(events, timestamp);

    if (!encoded.success) {
      return encoded;
    }

    const snapshotKey = makeRoomSnapshotCacheKey(roomId);
    const done = await this.queueRedisService.setInCacheNoStringify(
      snapshotKey,
      encoded.data,
      DAYS_1,
    );

    if (!done.success) {
      return done;
    }

    return { success: true, error: null, data: snapshotKey };
  }

  private async getLatestSnapshot(
    roomId: string,
  ): Promise<FnResult<DrawEvent[]>> {
    try {
      const { success, error, data } =
        await this.queueRedisService.getFromCacheNoParse<Buffer>(
          makeRoomSnapshotCacheKey(roomId),
        );

      if (!success) {
        this.logger.error({
          message: 'Failed to get canvas snapshot from redis',
          error,
        });

        return { success, error, data };
      }

      if (success && data) {
        const decoded = this.binaryEncodingService.decode(data);

        if (!decoded.success) {
          this.logger.error({
            message: 'Failed to decode canvas snapshot from redis',
            error: decoded.error,
          });

          return { success: false, data: null, error: decoded.error };
        }

        return { success: true, data: decoded.data.events || [], error: null };
      }

      this.logger.debug({
        message: `Cache miss: no snapshot for room:${roomId} in cache, getting from database`,
      });

      const latestSnapshot = await this.databaseService.snapshots.findFirst({
        where: {
          room_id: roomId,
        },
        orderBy: {
          timestamp: 'desc',
        },
        take: 1,
        select: {
          payload: true,
          timestamp: true,
        },
      });

      if (!latestSnapshot) {
        this.logger.debug({
          message: `No snapshot for room:${roomId} in database`,
        });
        return { success: true, data: [], error: null };
      }

      const storeSnapshot = await this.encodeSnapshot(
        roomId,
        latestSnapshot.payload as unknown as DrawEvent[],
        latestSnapshot.timestamp.getTime(),
      );

      if (storeSnapshot.error) {
        this.logger.error({
          message: `Failed to store snapshot for room:${roomId} in cache`,
          error: storeSnapshot.error,
        });
      }

      return {
        success: true,
        data: latestSnapshot.payload as unknown as DrawEvent[],
        error: null,
      };
    } catch (error) {
      return {
        data: null,
        success: false,
        error: makeError(error),
      };
    }
  }

  private getAccessTokenFromCookies(client: Socket): string | null {
    const cookieHeader = client.handshake.headers.cookie;

    if (!cookieHeader) return null;

    const cookies = cookie.parseCookie(cookieHeader);

    return cookies['access_token'] || null;
  }

  private async extractUserInfoFromAccessToken(
    token: string,
  ): Promise<FnResult<{ userId: string }>> {
    try {
      const userInfo = await this.jwtService.verifyAsync<{
        userId: string;
      }>(token);

      return { success: true, data: userInfo, error: null };
    } catch (error) {
      return { success: false, data: null, error: makeError(error) };
    }
  }

  private async getUserFromCurrentlyActiveList(roomId: string, userId: string) {
    const roomKey = makeRoomsUsersCacheKey(roomId);
    const roomUserIdKey = makeRoomUsersIdCacheKey(roomId, userId);

    const result = await this.queueRedisService.hGetFromCache<UserData>(
      roomKey,
      roomUserIdKey,
    );

    return result;
  }

  private async addUserToCurrentlyActiveUsersList(
    roomId: string,
    userInfo: UserData,
  ) {
    const roomKey = makeRoomsUsersCacheKey(roomId);
    const roomUserIdKey = makeRoomUsersIdCacheKey(roomId, userInfo.userId);

    const result = await this.queueRedisService.hSetInCache(
      roomKey,
      roomUserIdKey,
      userInfo,
      DAYS_1,
    );

    return result;
  }

  private async removeUserFromCurrentlyActiveList(
    roomId: string,
    userId: string,
  ): Promise<FnResult<null>> {
    const roomKey = makeRoomsUsersCacheKey(roomId);
    const roomUserIdKey = makeRoomUsersIdCacheKey(roomId, userId);

    const result = await this.queueRedisService.hDeleteFromCache(
      roomKey,
      roomUserIdKey,
    );

    return result;
  }

  private async getAllCurrentlyActiveUsersInRoom(
    roomId: string,
  ): Promise<FnResult<UserData[]>> {
    const roomKey = makeRoomsUsersCacheKey(roomId);

    const users =
      await this.queueRedisService.hGetAllFromCache<UserData>(roomKey);

    if (!users.success) {
      return { data: null, error: users.error, success: false };
    }

    const usersInRoom = Object.values(users.data);

    return { data: usersInRoom, error: null, success: true };
  }

  private async getUserSocket(
    server: Server,
    userId: string,
    roomId: string,
  ): Promise<FnResult<RemoteSocket<any, UserData> | null>> {
    try {
      const sockets = await server.in(roomId).fetchSockets();

      const usersSocket = sockets.find((socket) => {
        return (socket.data as UserData)?.userId === userId;
      });

      if (!usersSocket) {
        return { success: true, data: null, error: null };
      }

      return { success: true, data: usersSocket, error: null };
    } catch (error: unknown) {
      return { success: false, data: null, error: makeError(error) };
    }
  }

  private mergeSnapshotsWithPendingEvents(
    last: DrawEvent[] | null,
    pending: DrawEvent[],
  ) {
    const dedupeById = (events: DrawEvent[]) => {
      const seen = new Set<string>();
      return events.filter((ev) => {
        if (seen.has(ev.id)) return false;
        seen.add(ev.id);
        return true;
      });
    };

    const allEvents = dedupeById([...(last || []), ...pending]).sort((a, b) => {
      return Number(a.timestamp) - Number(b.timestamp);
    });

    return allEvents;
  }
}
