// Згенеровано фабрикою з оригіналу; змінюється лише регенерацією.
import type { Routes } from '@angular/router';

export const GENERATED_ROUTES: Routes = [
  {
    path: "",
    loadComponent: () => import('./routes/root/root.page').then((m) => m.RootPage),
  },
  {
    path: "app",
    loadComponent: () => import('./routes/app/app.page').then((m) => m.AppPage),
  },
  {
    path: "app/tasks/new",
    loadComponent: () => import('./routes/app-tasks-new/app-tasks-new.page').then((m) => m.AppTasksNewPage),
  },
  {
    path: "app/tasks/:id",
    loadComponent: () => import('./routes/app-tasks-id/app-tasks-id.page').then((m) => m.AppTasksIdPage),
  },
  {
    path: "app/tasks/:id/edit",
    loadComponent: () => import('./routes/app-tasks-id-edit/app-tasks-id-edit.page').then((m) => m.AppTasksIdEditPage),
  },
  {
    path: "login",
    loadComponent: () => import('./routes/login/login.page').then((m) => m.LoginPage),
  },
];
