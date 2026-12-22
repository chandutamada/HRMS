import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import * as express from 'express';
import * as path from 'path';
import * as fs from 'fs';

async function bootstrap() {
  const logger = new Logger('HRMS_Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });

  const configService = app.get(ConfigService);
  const trustProxyRaw =
    configService.get<string>('TRUST_PROXY_HOPS') ||
    configService.get<string>('TRUST_PROXY') ||
    '1';
  const trustProxyHops = Number(trustProxyRaw);
  app.set('trust proxy', Number.isFinite(trustProxyHops) && trustProxyHops >= 0 ? trustProxyHops : 1);

  const port = configService.get<number>('PORT') || 4000;
  const prefix = configService.get<string>('API_PREFIX') || '/api';
  const rawOrigins =
    configService.get<string>('CORS_ORIGINS') ||
    configService.get<string>('CORS_ORIGIN') ||
    '';
  const allowedOrigins = rawOrigins
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  // Explicit CORS allow-list (mobile apps and server-to-server callers do not send an Origin header)
  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${origin} not allowed by CORS`), false);
    },
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders: 'Content-Type,Authorization,x-company-id,X-Requested-With,Accept,Origin',
    credentials: true,
  });

  // Rewrite legacy /uploads/faces/* and /uploads/attendance/* paths to the guarded /api/uploads/* controller
  app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
    if (req.url.startsWith('/uploads/faces/') || req.url.startsWith('/uploads/attendance/')) {
      req.url = `/api${req.url}`;
    }
    next();
  });

  // Global Prefix
  app.setGlobalPrefix(prefix.replace(/^\//, ''));

  // Global Validation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  // Global Filter & Interceptor
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  // Raise body limit strictly on upload/import endpoints, keep global limit tight (1 MB)
  const uploadJsonParser = express.json({ limit: '15mb' });
  const uploadUrlParser = express.urlencoded({ limit: '15mb', extended: true });
  app.use('/api/attendance', uploadJsonParser, uploadUrlParser);
  app.use('/api/employees/me/avatar', uploadJsonParser, uploadUrlParser);
  app.use('/api/employees/me/face', uploadJsonParser, uploadUrlParser);
  app.use('/api/employees/:id/avatar', uploadJsonParser, uploadUrlParser);
  app.use('/api/employees/:id/face', uploadJsonParser, uploadUrlParser);
  app.use('/api/employees/bulk', uploadJsonParser, uploadUrlParser);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ limit: '1mb', extended: true }));

  // Static uploads directory for employee avatars and documents
  const uploadsDir = path.join(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  const avatarsDir = path.join(uploadsDir, 'avatars');
  if (!fs.existsSync(avatarsDir)) {
    fs.mkdirSync(avatarsDir, { recursive: true });
  }
  const attendanceDir = path.join(uploadsDir, 'attendance');
  if (!fs.existsSync(attendanceDir)) {
    fs.mkdirSync(attendanceDir, { recursive: true });
  }
  const facesDir = path.join(uploadsDir, 'faces');
  if (!fs.existsSync(facesDir)) {
    fs.mkdirSync(facesDir, { recursive: true });
  }
  const uploadStaticOptions: Parameters<typeof express.static>[1] = {
    setHeaders: (res, filePath) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      const ext = path.extname(filePath).toLowerCase();
      if (['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
        res.setHeader('Content-Disposition', 'inline');
      } else {
        res.setHeader('Content-Disposition', 'attachment');
      }
    },
  };
  app.use('/uploads/avatars', express.static(avatarsDir, uploadStaticOptions));
  app.use('/api/uploads/avatars', express.static(avatarsDir, uploadStaticOptions));

  // Swagger OpenAPI Documentation (disabled in production unless explicitly enabled)
  const isProd = configService.get<string>('NODE_ENV') === 'production';
  const enableSwagger = configService.get<string>('ENABLE_SWAGGER') === 'true';
  if (!isProd || enableSwagger) {
    const config = new DocumentBuilder()
      .setTitle('HRMS API with Google Maps Geofencing')
      .setDescription(
        'Enterprise REST API for greytHR-style HRMS supporting SUPERBEE, GTIDS, and GTIB with 50m Google Maps geofence attendance, role isolation, leave, and payroll.',
      )
      .setVersion('1.0.0')
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          name: 'Authorization',
          description: 'Enter JWT Bearer token',
          in: 'header',
        },
        'bearer',
      )
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true,
      },
    });
  }

  await app.listen(port, '0.0.0.0');
  logger.log(`========================================================`);
  logger.log(`🚀 HRMS NestJS API running on: http://localhost:${port}${prefix}`);
  if (!isProd || enableSwagger) {
    logger.log(`📚 Swagger OpenAPI Documentation at: http://localhost:${port}/api/docs`);
  }
  logger.log(`========================================================`);
}

bootstrap();
