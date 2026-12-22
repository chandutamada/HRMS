import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { Request, Response } from 'express';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: any = 'Internal server error';
    let errorType = 'InternalServerError';
    let requestId: string | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();
      if (typeof res === 'object' && res !== null) {
        message = (res as any).message || (res as any).error || res;
        errorType = (res as any).error || exception.name;
      } else {
        message = res;
        errorType = exception.name;
      }
    } else if (exception instanceof Error) {
      requestId = crypto.randomUUID();
      this.logger.error(
        `Unhandled Exception [${requestId}]: ${exception.message}`,
        exception.stack,
      );
      const isProd = process.env.NODE_ENV === 'production';
      message = isProd ? 'Internal server error' : exception.message;
      errorType = isProd ? 'InternalServerError' : exception.name;
    }

    response.status(status).json({
      success: false,
      statusCode: status,
      error: errorType,
      message: Array.isArray(message) ? message.join('; ') : message,
      ...(requestId ? { requestId } : {}),
      path: request.url,
      timestamp: new Date().toISOString(),
    });
  }
}
