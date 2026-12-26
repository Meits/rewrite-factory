import { DOCUMENT } from '@angular/common';
import { inject, provideAppInitializer, type EnvironmentProviders } from '@angular/core';
import { Title } from '@angular/platform-browser';

const APP_TITLE = 'Taskboard';
const APP_LANGUAGE = 'uk';

export function provideAppMetadata(): EnvironmentProviders {
  return provideAppInitializer(() => {
    inject(Title).setTitle(APP_TITLE);
    inject(DOCUMENT).documentElement.lang = APP_LANGUAGE;
  });
}
