# Null Void Server

The Server is the main backend service for the Null Void collaborative drawing system. It handles HTTP requests, WebSocket connections, real-time communication, and runs the background worker that snapshots idle rooms.

## Responsibilities

- Handles HTTP requests for room management, account management, and authentication.
- Manages WebSocket connections and real-time communication.
- Consumes the idle-snapshots BullMQ queue, folding a room's pending draw events into a snapshot once it goes idle.
- Provides REST API endpoints for client interactions.
- Ensures real-time updates and synchronization across clients.

# Project Structure

```
server/
├── prisma/ # Prisma configuration
├── proto/ # Protocol buffers
├── src/ # Business logic
│ ├──   core/ # Core deps
│ │ ├── common/ # Common utilities
│ │ └── modules/ # Module-specific business logic
│ │ ├── accounts/ # Account management logic
│ │ ├── auth/ # Authentication logic
│ │ ├── health/ # Health check endpoints
│ │ └── rooms/ # Room management logic
│ ├── types/ # TypeScript type definitions
│ ├── app.module.ts # Application and module entry points
│ └── main.ts # Main entry point
```
