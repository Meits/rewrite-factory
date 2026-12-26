import { provideHttpClient, withFetch } from '@angular/common/http';
import { ApplicationConfig, provideZoneChangeDetection } from '@angular/core';
import { provideRouter, type Routes, withComponentInputBinding } from '@angular/router';

import { APP_ROUTES } from './app.routes';
import { APP_PROVIDERS } from './core/app.providers';

/** Корінь сайту в оригіналі лише перенаправляє на список задач. */
const ROUTES: Routes = [{ path: '', pathMatch: 'full', redirectTo: 'app' }, ...APP_ROUTES];

export const appConfig: ApplicationConfig = {
  providers: [
    provideZoneChangeDetection({ eventCoalescing: true }),
    provideRouter(ROUTES, withComponentInputBinding()),
    provideHttpClient(withFetch()),
    ...APP_PROVIDERS,
  ],
};
