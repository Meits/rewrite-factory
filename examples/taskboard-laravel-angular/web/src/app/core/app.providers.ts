import type { EnvironmentProviders, Provider } from '@angular/core';

import { provideAppMetadata } from './metadata/app-metadata.provider';
import { provideCurrentRole } from './session/current-role.provider';

/** Провайдери застосунку поза каркасом (зокрема CURRENT_ROLE з core/role.guard). */
export const APP_PROVIDERS: (Provider | EnvironmentProviders)[] = [provideAppMetadata(), provideCurrentRole()];
