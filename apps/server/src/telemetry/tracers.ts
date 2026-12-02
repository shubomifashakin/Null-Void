import { trace } from '@opentelemetry/api';

export const roomsTracer = trace.getTracer('null-void.server.rooms', '1.0.0');
