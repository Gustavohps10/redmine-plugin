import {
  AddonConnectionAuthenticator,
  AddonContext,
  Either,
} from '@rastrokit/sdk'
import { describe, expect, it, vi } from 'vitest'

import RedmineAddon from '../src/index'

describe('RedmineAddon Connection Authenticator', () => {
  it('registra o authenticator com authProfileId "redmine-instance" na ativacao', () => {
    let registeredAuthenticator: AddonConnectionAuthenticator | null = null
    const registerAuthenticator = vi.fn(
      (authenticator: AddonConnectionAuthenticator) => {
        registeredAuthenticator = authenticator
        return Either.success()
      },
    )

    const mockContext = {
      contributions: {
        analytics: {
          register: vi.fn(() => Either.success()),
          unregister: vi.fn(),
        },
        dataSources: { register: vi.fn(), unregister: vi.fn() },
        settings: { register: vi.fn() },
        connections: {
          registerAuthenticator,
          unregisterAuthenticator: vi.fn(() => Either.success()),
          registerSchema: vi.fn(() => Either.success()),
          unregisterSchema: vi.fn(),
          registerProfiles: vi.fn(() => Either.success()),
          unregisterProfiles: vi.fn(() => Either.success()),
        },
        menus: {
          sidebar: { register: vi.fn() },
          timerbar: { register: vi.fn() },
        },
        commands: { register: vi.fn(), execute: vi.fn() },
        themes: { register: vi.fn(), unregister: vi.fn() },
      },
      host: {
        notifications: { success: vi.fn() },
      },
    } as unknown as AddonContext

    const addon = new RedmineAddon()
    addon.activate(mockContext)

    expect(
      mockContext.contributions.connections.registerSchema,
    ).toHaveBeenCalledWith(
      'redmine-instance',
      expect.arrayContaining([
        expect.objectContaining({ id: 'access', groups: expect.any(Array) }),
        expect.objectContaining({ id: 'server', groups: expect.any(Array) }),
      ]),
    )

    expect(
      mockContext.contributions.connections.registerProfiles,
    ).toHaveBeenCalledWith([
      expect.objectContaining({
        connectionProfileId: 'redmine-instance',
        cardinality: 'multi',
      }),
    ])
    expect(registerAuthenticator).toHaveBeenCalledTimes(1)
    expect(registeredAuthenticator).not.toBeNull()
    if (registeredAuthenticator) {
      const auth = registeredAuthenticator as Extract<
        AddonConnectionAuthenticator,
        { method: 'credentials' }
      >
      expect(auth.method).toBe('credentials')
      expect(auth.authProfileId).toBe('redmine-instance')
      expect(auth.supportsRefresh).toBe(false)
      expect(auth.supportsRevocation).toBe(false)
    }
  })

  it('desregistra o authenticator na desativacao', () => {
    const unregisterAuthenticator = vi.fn()
    const mockContext = {
      contributions: {
        analytics: {
          register: vi.fn(() => Either.success()),
          unregister: vi.fn(),
        },
        dataSources: { register: vi.fn(), unregister: vi.fn() },
        settings: { register: vi.fn() },
        connections: {
          registerAuthenticator: vi.fn(() => Either.success()),
          unregisterAuthenticator,
          registerSchema: vi.fn(() => Either.success()),
          unregisterSchema: vi.fn(),
          registerProfiles: vi.fn(() => Either.success()),
          unregisterProfiles: vi.fn(() => Either.success()),
        },
        menus: {
          sidebar: { register: vi.fn() },
          timerbar: { register: vi.fn() },
        },
        commands: { register: vi.fn(), execute: vi.fn() },
        themes: { register: vi.fn(), unregister: vi.fn() },
      },
      host: {
        notifications: { success: vi.fn() },
      },
    } as unknown as AddonContext

    const addon = new RedmineAddon()
    addon.activate(mockContext)
    addon.deactivate()

    expect(
      mockContext.contributions.connections.unregisterProfiles,
    ).toHaveBeenCalledOnce()
    expect(unregisterAuthenticator).toHaveBeenCalledWith('redmine-instance')
  })
})
