import { metrics } from '@opentelemetry/api';

const m = metrics.getMeter('null-void.server', '1.0.0');

export type RoomErrorAction =
  | 'draw'
  | 'connect'
  | 'update_room_info'
  | 'disconnect'
  | 'remove_user'
  | 'leave'
  | 'promote_user'
  | 'move_user';

const roomErrorCounter = m.createCounter('room.errors', {
  description: 'Number of errors encountered while handling room actions',
});

export function recordRoomError(action: RoomErrorAction, errorCode: number) {
  roomErrorCounter.add(1, { action, 'error.code': errorCode });
}
