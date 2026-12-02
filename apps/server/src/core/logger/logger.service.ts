import { Injectable, LoggerService, LogLevel } from '@nestjs/common';

import { createLogger, format, transports, Logger } from 'winston';

import { AppConfigService } from '../app-config/app-config.service';

const levels = {
  fatal: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  verbose: 5,
} as const;

type WinstonLevel = keyof typeof levels;

const nestToWinston: Record<LogLevel, WinstonLevel> = {
  fatal: 'fatal',
  error: 'error',
  warn: 'warn',
  log: 'info',
  debug: 'debug',
  verbose: 'verbose',
};

function serializeError(error: Error): Record<string, unknown> {
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    ...(error.cause !== undefined && {
      cause:
        error.cause instanceof Error
          ? serializeError(error.cause)
          : error.cause,
    }),
  };
}

@Injectable()
export class AppLogger implements LoggerService {
  private readonly logger: Logger;

  constructor(private readonly configService: AppConfigService) {
    const environment = this.configService.ENVIRONMENT.data ?? 'development';
    const logLevel = this.configService.LOG_LEVEL.data ?? 'info';

    this.logger = createLogger({
      levels,
      level: logLevel in levels ? logLevel : 'info',
      format: format.combine(
        format.timestamp(),
        environment === 'production'
          ? format.json()
          : format.combine(format.colorize(), format.simple()),
      ),
      transports: [new transports.Console()],
    });
  }

  log(message: unknown, ...optionalParams: unknown[]) {
    this.write('log', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]) {
    this.write('error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]) {
    this.write('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]) {
    this.write('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]) {
    this.write('verbose', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]) {
    this.write('fatal', message, optionalParams);
  }

  private write(level: LogLevel, message: unknown, params: unknown[]) {
    const rest = [...params];
    const meta: Record<string, unknown> = {};

    if (rest.length && typeof rest[rest.length - 1] === 'string') {
      meta.context = rest.pop();
    }

    if (level === 'error' || level === 'fatal') {
      const stack = rest[0];

      if (typeof stack === 'string' && stack.includes('\n    at ')) {
        meta.stack = stack;
        rest.shift();
      }
    }

    const extra = rest.filter((p) => p !== undefined);
    if (extra.length) meta.params = extra;

    let text: string;

    if (message instanceof Error) {
      text = message.message;
      meta.error = message;
    } else if (message !== null && typeof message === 'object') {
      const { message: msg, ...fields } = message as Record<string, unknown>;

      text = typeof msg === 'string' ? msg : '';
      Object.assign(meta, fields);
    } else {
      text = String(message);
    }

    for (const [key, value] of Object.entries(meta)) {
      if (value instanceof Error) meta[key] = serializeError(value);
    }

    // nosemgrep: semgrep.rules.structured-logging -- NestJS-to-Winston adapter preserves the supplied metadata.
    this.logger.log(nestToWinston[level], text, meta);
  }
}
