// Згенеровано фабрикою з оригіналу; змінюється лише регенерацією.
import type { Routes } from '@angular/router';
import { roleGuard } from './core/role.guard';

export const APP_ROUTES: Routes = [
  {
    path: "app",
    canActivate: [roleGuard(["superadmin"])],
    loadComponent: () => import('./routes/app/app.page').then((m) => m.AppPage),
  },
  {
    path: "app/tasks/new",
    canActivate: [roleGuard(["superadmin"])],
    loadComponent: () => import('./routes/app-tasks-new/app-tasks-new.page').then((m) => m.AppTasksNewPage),
  },
  {
    path: "app/tasks/:id",
    canActivate: [roleGuard(["superadmin"])],
    loadComponent: () => import('./routes/app-tasks-id/app-tasks-id.page').then((m) => m.AppTasksIdPage),
  },
  {
    path: "app/tasks/:id/edit",
    canActivate: [roleGuard(["superadmin"])],
    loadComponent: () => import('./routes/app-tasks-id-edit/app-tasks-id-edit.page').then((m) => m.AppTasksIdEditPage),
  },
  {
    path: "login",
    canActivate: [roleGuard(["anon"])],
    loadComponent: () => import('./routes/login/login.page').then((m) => m.LoginPage),
  },
];
