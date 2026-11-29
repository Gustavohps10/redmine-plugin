import { type AddonContext, AppError, Either } from '@rastrokit/sdk'
import { describe, expect, it, vi } from 'vitest'

import RedmineAddon from '../src/index'

describe('Redmine connection registration failures', () => {
  it.each(['profiles', 'schema', 'authenticator'])(
    'stops activation after rejected %s',
    (stage) => {
      const connections = {
        registerSchema: vi.fn((): Either<AppError, void> => Either.success()),
        unregisterSchema: vi.fn(),
        registerProfiles: vi.fn((): Either<AppError, void> => Either.success()),
        registerAuthenticator: vi.fn((): Either<AppError, void> =>
          Either.success(),
        ),
        unregisterProfiles: vi.fn(),
      }
      if (stage === 'profiles')
        connections.registerProfiles.mockReturnValue(
          Either.failure(AppError.Unauthorized('AUTH_CAPABILITY_REQUIRED')),
        )
      if (stage === 'schema')
        connections.registerSchema.mockReturnValue(
          Either.failure(AppError.NotFound('CONNECTION_PROFILE_NOT_FOUND')),
        )
      if (stage === 'authenticator')
        connections.registerAuthenticator.mockReturnValue(
          Either.failure(AppError.ValidationError('AUTH_PROFILE_ID_REQUIRED')),
        )

      const registerDataSource = vi.fn()
      const notifyError = vi.fn(async () => 'notification')
      const context = {
        contributions: {
          connections,
          dataSources: { register: registerDataSource },
          menus: {
            sidebar: { register: vi.fn() },
            timerbar: { register: vi.fn() },
          },
          commands: { register: vi.fn() },
          themes: { register: vi.fn() },
        },
        host: { notifications: { error: notifyError, success: vi.fn() } },
      } as unknown as AddonContext

      new RedmineAddon().activate(context)

      expect(registerDataSource).not.toHaveBeenCalled()
      expect(notifyError).toHaveBeenCalledOnce()
      if (stage !== 'profiles')
        expect(connections.unregisterProfiles).toHaveBeenCalledOnce()
    },
  )
})
