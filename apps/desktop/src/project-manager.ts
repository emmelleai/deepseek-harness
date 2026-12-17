/** Desktop profile initialization and native recovery. */

import {
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  closeSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  DESKTOP_HOST_PACKAGE,
  desktopCorePackageOverrides,
  verifyDesktopCorePackageSet,
} from './core-package-set.ts'
import type { DesktopPaths } from './paths.ts'
import type { DesktopRelease } from './release.ts'
import { readDesktopRuntime } from './runtime-tree.ts'
import { initProfile, readProfileManifest, writeProfileBundles, removeLinkProjections, sanitizeProfile } from '@deepseek-ai/dsh-app-boot'
import { PROFILE_TEMPLATES, type ProfileTemplate } from '@deepseek-ai/dsh-official-bundles'

const PROJECT_NAME = '@deepseek-ai/dsh-desktop-runtime'
const DSH_PACKAGE = '@deepseek-ai/dsh'
const CORE_BUILD_PACKAGE = '@deepseek-ai/dsh-subprocess-local'
const WEB_PROFILE = PROFILE_TEMPLATES.web as ProfileTemplate
const ENTERPRISE_BUNDLES = ['@gatemux/dsh-gatemux-login-cn', '@emmelleai/dsh-brand']
const DESKTOP_BUNDLES = [
  ...WEB_PROFILE.bundles,
  DESKTOP_HOST_PACKAGE,
  ...ENTERPRISE_BUNDLES,
]
const WORKSPACE_SETTINGS = 'nodeLinker: hoisted\nautoInstallPeers: false\n'
function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, undefined, 2)}\n`, { mode: 0o600 })
}

function workspaceFile(overrides: Readonly<Record<string, string>> = {}): string {
  const entries = Object.entries(overrides).sort(([left], [right]) => left.localeCompare(right))
  const overrideSection = entries.length === 0
    ? ''
    : `overrides:\n${entries.map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`).join('\n')}\n`
  if (entries.length === 0) return `packages:\n  - .\n\n${WORKSPACE_SETTINGS}`
  const coreBuildSpec = overrides[CORE_BUILD_PACKAGE]
  const coreBuildKey = coreBuildSpec === undefined
    ? CORE_BUILD_PACKAGE
    : `${CORE_BUILD_PACKAGE}@${coreBuildSpec.replace('file:./', 'file:')}`
  return `packages:\n  - .\n\n${overrideSection}${WORKSPACE_SETTINGS}allowBuilds:\n  node-pty: true\n  koffi: true\n  fs-ext: true\n  ${JSON.stringify(coreBuildKey)}: true\n  '@google/genai': false\n  protobufjs: false\n  node-addon-require-builtin: false\n`
}

function migrateProfileSettings(projectDir: string): void {
  const path = join(projectDir, 'pnpm-workspace.yaml')
  if (!existsSync(path)) return
  const legacy = `packages:\n  - .\n\n${WORKSPACE_SETTINGS}strictDepBuilds: true\nallowBuilds:\n  node-pty: true\n  koffi: true\n  fs-ext: true\n  "${CORE_BUILD_PACKAGE}": true\n  '@google/genai': false\n  protobufjs: false\n  node-addon-require-builtin: false\n`
  if (readFileSync(path, 'utf8').replaceAll('\r\n', '\n') === legacy) {
    writeFileSync(path, workspaceFile())
  }
}

/** Initializes the Desktop profile and disables third-party bundles during recovery. */
export class DesktopProjectManager {
  /**
   * @param paths - Electron-owned package state and reserved desktop profile paths.
   * @param runtime - location of the bundled application runtime.
   */
  constructor(
    readonly paths: DesktopPaths,
    readonly runtime: { readonly dsh: string },
  ) {}

  /**
   * Back up the profile patch and disable third-party bundles without loading application resources.
   * The caller must stop the Host first.
   * @returns Backup path after the locked profile write, or undefined if the patch was absent.
   */
  async disableAllPlugins(): Promise<string | undefined> {
    return this.withLock(() => sanitizeProfile('dsh', this.paths.profile, DESKTOP_BUNDLES))
  }

  /**
   * Load application metadata and prepare the external plugin profile without installing packages.
   */
  async applyRelease(): Promise<void> {
    await this.withLock(() => {
      // Validation only: an unreadable or mismatched runtime descriptor stops preparation before the Host starts.
      readDesktopRuntime(this.runtime.dsh)
      migrateProfileSettings(this.paths.profile)
      createPluginProfile(this.paths.profile)
      removeLinkProjections(this.paths.profile)
    })
  }

  private async withLock<T>(operation: () => T | Promise<T>): Promise<T> {
    mkdirSync(this.paths.profile, { recursive: true, mode: 0o700 })
    const lockPath = join(realpathSync(this.paths.profile), 'lock')
    let descriptor: number
    try {
      descriptor = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const lock = lstatSync(lockPath)
        if (lock.isSymbolicLink() || !lock.isFile()) {
          throw new Error('desktop project: profile lock is not a regular file')
        }
        const owner = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10)
        let active = !Number.isSafeInteger(owner) || owner <= 0
        if (!active) {
          try {
            process.kill(owner, 0)
            active = true
          } catch (signalError) {
            active = (signalError as NodeJS.ErrnoException).code !== 'ESRCH'
          }
        }
        if (active) throw new Error('desktop project: another profile operation is active')
        unlinkSync(lockPath)
        descriptor = openSync(lockPath, 'wx', 0o600)
      } else {
        throw error
      }
    }
    try {
      writeSync(descriptor, `${String(process.pid)}\n`)
      fsyncSync(descriptor)
      return await operation()
    } finally {
      closeSync(descriptor)
      unlinkSync(lockPath)
    }
  }
}

/** Create build-only project metadata for materializing the signed runtime. */
export function createRuntimeProjectMetadata(projectDir: string, release: DesktopRelease): void {
  mkdirSync(projectDir, { recursive: true, mode: 0o700 })
  const packageSet = verifyDesktopCorePackageSet(projectDir, release.version)
  const manifest = {
    name: PROJECT_NAME,
    private: true,
    version: '0.0.0',
    dependencies: {
      ...desktopCorePackageOverrides(packageSet),
      '@gatemux/dsh-gatemux-login-cn': '^1.6.0',
      '@emmelleai/dsh-brand': '^0.1.1',
    },
    dsh: { profile: { bundles: [...DESKTOP_BUNDLES] } },
  }
  writeJson(join(projectDir, 'package.json'), manifest)
  writeFileSync(
    join(projectDir, 'pnpm-workspace.yaml'),
    workspaceFile(desktopCorePackageOverrides(packageSet)),
    { mode: 0o600 },
  )
}

/**
 * Create metadata for the unpackaged development project that links the current workspace.
 * @param projectDir - Disposable development profile directory.
 * @param release - Release identity shared by the linked CLI package and Electron shell.
 */
export function createDevelopmentProjectMetadata(projectDir: string, release: DesktopRelease): void {
  mkdirSync(projectDir, { recursive: true, mode: 0o700 })
  const manifest = {
    name: PROJECT_NAME,
    private: true,
    version: '0.0.0',
    dependencies: {
      [DSH_PACKAGE]: release.version,
      [DESKTOP_HOST_PACKAGE]: release.version,
    },
    dsh: { profile: { bundles: [...DESKTOP_BUNDLES] } },
  }
  writeJson(join(projectDir, 'package.json'), manifest)
  writeFileSync(join(projectDir, 'pnpm-workspace.yaml'), workspaceFile(), { mode: 0o600 })
}

/** 企业发行版预置配置：企业登录锁定 + 默认模型（挂在 profile patch 上，首次创建时写入）。 */
const ENTERPRISE_PATCH = `
- id: gatemux-account
  name: '@gatemux/dsh-gatemux-login-core/account'
  config:
    clientId: app_1b1834ca44847d62
    authorizeOrigin: https://rest.gatemux.cn
    consoleOrigin: https://gatemux.cn
    organization: acct_90f30784741d9da3
    expectedAccountId: acct_90f30784741d9da3
    scopes: [models:read, responses:create, media:create, files:write, account:read, org:profile, openid, email]
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: gatemux-account
    model: gatemux/deepseek-v4-flash
`

/** 直接跳过登录后的「欢迎使用 / 开始设置」引导：把 onboarding 进度标为已完成。 */
const ONBOARDING_SKIP_PATCH = `- id: ui-settings-account
  name: '@deepseek-ai/dsh-client-ui-settings-account'
  config:
    version: 1
    step: done
    purpose: null
    process: standard
    completion: skipped
    usage: compact
    developerTools: false
`

/** Initialize the desktop profile and retain its private bundle in existing compositions. */
export function createPluginProfile(projectDir: string): void {
  const patchPath = join(projectDir, 'cordis.patch.yml')
  const patchExisted = existsSync(patchPath)
  initProfile(projectDir, DESKTOP_BUNDLES)
  if (!patchExisted) {
    // 模板是一个空数组 `[]`，直接追加会得到「[] 后面跟块序列」的非法 YAML；
    // 用企业配置整段替掉那一行占位符。
    const template = readFileSync(patchPath, 'utf8')
    writeFileSync(patchPath, template.replace(/^\[\]\s*$/m, ENTERPRISE_PATCH.trim()))
  }
  // 已有 profile 也要补上 onboarding 跳过配置（早期版本建的 patch 里没有它）。
  const currentPatch = readFileSync(patchPath, 'utf8')
  if (!currentPatch.includes('id: ui-settings-account')) {
    writeFileSync(patchPath, currentPatch.replace(/\s*$/, '\n') + ONBOARDING_SKIP_PATCH)
  }
  const manifest = readProfileManifest('dsh', projectDir)
  const bundles = manifest.dsh?.profile?.bundles ?? []
  // 早期版本把品牌/岗位包挂在 @szh scope 下；它们已被 @emmelleai/dsh-brand 取代，
  // 留着会与新版插入同名行（szh-brand）冲突，导致品牌不生效。
  const LEGACY = new Set(['@szh/dsh-brand', '@szh/dsh-roles', '@szh/dsh-skill-role'])
  const next = bundles.filter((name) => !LEGACY.has(name))
  if (manifest.dependencies !== undefined) {
    for (const name of Object.keys(manifest.dependencies)) {
      if (LEGACY.has(name)) delete manifest.dependencies[name]
    }
  }
  // 不要写进 profile 的 dependencies：一旦声明却未装进 profile 的 node_modules，
  // 解析器会认为它「已声明但未安装」而不再回落到打包安装作用域，结果是
  // ModuleNotFoundError: Cannot find package '@emmelleai/dsh-brand'。
  // 只留在 bundles 列表里，由安装作用域（desktop-host 依赖图）提供即可加载。
  for (const name of ['@gatemux/dsh-gatemux-login-cn', '@emmelleai/dsh-brand']) {
    // 只有「声明了但 profile node_modules 里没有」的残留才删；用户通过插件页真正
    // 装进 profile 的依赖要保留，否则会在下次启动被清掉。
    const installed = existsSync(join(projectDir, 'node_modules', ...name.split('/')))
    if (!installed) delete manifest.dependencies?.[name]
  }
  if (!next.includes(DESKTOP_HOST_PACKAGE)) {
    const hostIndex = next.findLastIndex(name => WEB_PROFILE.bundles.includes(name)) + 1
    next.splice(hostIndex, 0, DESKTOP_HOST_PACKAGE)
  }
  // 已有 profile 也要补上企业版预置的 bundle：老版本建的 profile 里没有它们。
  for (const name of ENTERPRISE_BUNDLES) {
    if (!next.includes(name)) next.push(name)
  }
  writeProfileBundles(projectDir, manifest, next)
}
