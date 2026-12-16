import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { join } from 'path';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Request, Response, NextFunction } from 'express';
import { AppModule } from './app.module';
import { PrismaExceptionFilter } from './common/filters/prisma-exception.filter';
import { HttpExceptionShapeFilter } from './common/filters/http-exception-shape.filter';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { assertProductionJwtSecretConfigured } from './common/security/jwt-secret';
import {
  corsOriginOption,
  isSwaggerEnabled,
} from './common/security/cors-origins';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { RedisIoAdapter } from './redis/redis-io.adapter';
import { isUseRedisEnabled } from './redis/redis.module';

function applySecurityHeaders(
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=()',
  );
  if (process.env.NODE_ENV === 'production') {
    res.setHeader(
      'Strict-Transport-Security',
      'max-age=31536000; includeSubDomains',
    );
  }
  next();
}

async function bootstrap() {
  assertProductionJwtSecretConfigured();

  // bufferLogs: true ensures early logs are captured and re-flushed via Pino
  // Disable default 100kb parsers so lab-config import (and similar JSON) can be larger.
  const bodyLimit = process.env.HTTP_JSON_BODY_LIMIT?.trim() || '10mb';
  const production = process.env.NODE_ENV === 'production';
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: production
      ? ['log', 'error', 'warn']
      : ['log', 'error', 'warn', 'debug', 'verbose'],
    bodyParser: false,
  });
  app.useBodyParser('json', { limit: bodyLimit });
  app.useBodyParser('urlencoded', { limit: bodyLimit, extended: true });

  app.set('trust proxy', 1);
  app.use(applySecurityHeaders);

  app.setBaseViewsDir(join(process.cwd(), 'views'));
  app.setViewEngine('hbs');

  const redisUrl = process.env.REDIS_URL?.trim();
  if (isUseRedisEnabled() && redisUrl) {
    const redisIoAdapter = new RedisIoAdapter(app, redisUrl);
    await redisIoAdapter.connectToRedis();
    app.useWebSocketAdapter(redisIoAdapter);
  } else {
    app.useWebSocketAdapter(new IoAdapter(app));
  }

  app.enableCors({
    origin: corsOriginOption(),
    credentials: true,
  });

  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  app.useGlobalInterceptors(new LoggingInterceptor());
  app.useGlobalFilters(new AllExceptionsFilter());
  // Nest runs the last registered filter first. Keep the specific filters
  // after the catch-all so their response bodies stay unchanged.
  app.useGlobalFilters(
    new HttpExceptionShapeFilter(),
    new PrismaExceptionFilter(),
  );

  if (isSwaggerEnabled()) {
    const config = new DocumentBuilder()
      .setTitle('Helty Hospital API')
      .setDescription('Hospital management system REST API')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api', app, document);
  }

  // Large .exe uploads over slow links can exceed Node's default 5-minute
  // requestTimeout; that closes the socket and the browser shows "Network error".
  const server = await app.listen(process.env.PORT ?? 4000);
  const uploadTimeoutMs = Number(process.env.HTTP_REQUEST_TIMEOUT_MS) || 0;
  server.setTimeout(uploadTimeoutMs);
  // Node 18+: IncomingMessage requestTimeout defaults to 300_000 ms.
  if (
    typeof (server as { requestTimeout?: number }).requestTimeout === 'number'
  ) {
    (server as { requestTimeout: number }).requestTimeout = uploadTimeoutMs;
  }
  if (
    typeof (server as { headersTimeout?: number }).headersTimeout === 'number'
  ) {
    // Must stay >= requestTimeout when requestTimeout is non-zero.
    (server as { headersTimeout: number }).headersTimeout =
      uploadTimeoutMs === 0 ? 0 : Math.max(uploadTimeoutMs + 60_000, 120_000);
  }
}
bootstrap();
