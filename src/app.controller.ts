import { Body, Controller, Get, Post, Render } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from './common/decorators';
import { AppService } from './app.service';

@Public()
@Controller('')
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  @Render('index')
  index(): object {
    return {};
  }

  @SkipThrottle()
  @Get('health')
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }

  @SkipThrottle()
  @Get('server-time')
  serverTime(): {
    iso: string;
    unixMs: number;
    minAppVersion?: string;
  } {
    return this.appService.getServerDateTime();
  }

  @Public()
  @Post()
  postHello(@Body() _body: unknown): string {
    return this.appService.getHello();
  }
}
