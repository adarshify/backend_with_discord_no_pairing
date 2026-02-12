import Docker from 'dockerode';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import { config } from '@config/index';
import { logger } from '@utils/logger';
import { portManager } from './PortManager';
import { Deployment } from '@models/Deployment';
import { ContainerConfig, IDecryptedSecrets } from '../types';
import net from 'net';

const AGENT_IMAGE = process.env.AGENT_IMAGE || config.docker.agentImage;
const CONTAINER_PREFIX = process.env.CONTAINER_PREFIX || config.docker.containerPrefix;

const AGENT_PORT = Number(process.env.AGENT_INTERNAL_PORT || config.agent.internalPort);
const MEMORY_LIMIT = Number(process.env.AGENT_MEMORY_LIMIT || config.agent.memoryLimit);
const CPU_LIMIT = Number(process.env.AGENT_CPU_LIMIT || config.agent.cpuLimit);

// IMPORTANT: allow .env to override docker data path
const RAW_DATA_PATH = (process.env.DOCKER_DATA_PATH || config.docker.dataPath || '').trim();

/**
 * Normalizes DOCKER_DATA_PATH / config.docker.dataPath to an absolute path
 * and formats it safely for Docker bind mounts across OSes.
 *
 * - On Windows: returns a Docker-friendly path like "C:/simpleclaw-data"
 * - On Linux/macOS: returns a normal absolute POSIX path
 * - Prevents accidentally using Windows drive paths on Linux/macOS
 */
function normalizeDataPath(p: string): string {
  const raw = (p || '').trim();
  if (!raw) throw new Error(`docker.dataPath / DOCKER_DATA_PATH is empty`);

  const isWin = process.platform === 'win32';
  const looksLikeWinDrive = /^[A-Za-z]:[\\/]/.test(raw);

  // If someone passed a Windows drive path on Linux/macOS, fail loudly.
  if (!isWin && looksLikeWinDrive) {
    throw new Error(
      `Invalid DOCKER_DATA_PATH on Linux/macOS: "${raw}". ` +
        `Use a Linux path like "/home/<user>/simpleclaw-data" or "/var/lib/simpleclaw-data".`
    );
  }

  // Resolve relative -> absolute (works on all OS)
  const abs = path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);

  if (isWin) {
    // Docker bind paths behave best with forward slashes
    const forward = abs.replace(/\\/g, '/');
    // Normalize drive letter casing
    return forward.replace(/^([a-z]):\//, (_, d) => `${String(d).toUpperCase()}:/`);
  }

  return abs;
}

/**
 * Returns true if a path exists and is writable by the current process.
 */
function isWritableDir(p: string): boolean {
  try {
    fsSync.mkdirSync(p, { recursive: true });
    fsSync.accessSync(p, fsSync.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks a safe base data directory:
 * - Prefer DOCKER_DATA_PATH if writable
 * - Else fallback to a user-writable directory:
 *   Linux/macOS: ~/.simpleclaw-data
 *   Windows: %USERPROFILE%\.simpleclaw-data
 */
function resolveBaseDataPath(): string {
  const wanted = RAW_DATA_PATH ? normalizeDataPath(RAW_DATA_PATH) : '';

  // If user provided a path, try to use it
  if (wanted) {
    if (isWritableDir(wanted)) {
      logger.info('Using DOCKER_DATA_PATH', { path: wanted });
      return wanted;
    }

    // Not writable -> fallback (this is your EACCES fix)
    const fallback = path.join(os.homedir(), '.simpleclaw-data');
    if (isWritableDir(fallback)) {
      logger.warn('DOCKER_DATA_PATH not writable, falling back to user directory', {
        wanted,
        fallback,
      });
      return fallback;
    }

    // If even fallback isn't writable, fail clearly
    throw new Error(
      `Neither DOCKER_DATA_PATH nor fallback path is writable.\n` +
        `Wanted: ${wanted}\nFallback: ${fallback}\n` +
        `Fix: create and chown the directory, or set DOCKER_DATA_PATH to a writable location.`
    );
  }

  // If nothing provided, use fallback
  const fallback = path.join(os.homedir(), '.simpleclaw-data');
  if (isWritableDir(fallback)) {
    logger.info('DOCKER_DATA_PATH not set; using fallback data directory', { path: fallback });
    return fallback;
  }

  throw new Error(
    `DOCKER_DATA_PATH not set and fallback is not writable.\n` +
      `Fallback: ${fallback}\n` +
      `Fix: set DOCKER_DATA_PATH to a writable folder.`
  );
}

const BASE_DATA_PATH = resolveBaseDataPath();

export class DockerService {
  private docker: Docker;
  private healthCheckIntervals: Map<string, NodeJS.Timeout> = new Map();

  constructor() {
    const isWin = process.platform === 'win32';

    // Priority:
    // 1) DOCKER_HOST env
    // 2) app config docker.socketPath
    // 3) OS default
    const raw =
      process.env.DOCKER_HOST?.trim() ||
      config.docker.socketPath?.trim() ||
      (isWin ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock');

    try {
      // Windows named pipe
      if (raw.startsWith('npipe://') || raw.startsWith('npipe:////')) {
        const pipePath = raw
          .replace(/^npipe:\/\//, '')
          .replace(/^npipe:\/{4}/, '//'); // npipe:////./pipe/... -> //./pipe/...
        this.docker = new Docker({ socketPath: pipePath });
        logger.info(`Docker client initialized via Windows named pipe`, { socketPath: pipePath });
        return;
      }

      // Unix socket
      if (raw.startsWith('unix://')) {
        const socketPath = raw.replace('unix://', '');
        this.docker = new Docker({ socketPath });
        logger.info(`Docker client initialized via Unix socket`, { socketPath });
        return;
      }

      // direct socket path
      if (raw.startsWith('/') && raw.endsWith('.sock')) {
        this.docker = new Docker({ socketPath: raw });
        logger.info(`Docker client initialized via Unix socket`, { socketPath: raw });
        return;
      }

      // TCP / HTTP
      if (raw.startsWith('http://') || raw.startsWith('tcp://')) {
        const httpish = raw.replace('tcp://', 'http://');
        const url = new URL(httpish);
        const port = Number(url.port) || 2375;

        this.docker = new Docker({
          host: url.hostname,
          port,
          protocol: 'http',
        });

        logger.info(`Docker client initialized via TCP`, { host: url.hostname, port });
        return;
      }

      // Fallback: treat as socket/pipe path
      this.docker = new Docker({ socketPath: raw });
      logger.info(`Docker client initialized via Pipe/Socket`, { socketPath: raw });
    } catch (e: any) {
      logger.error('Failed to initialize Docker client', { raw, error: e?.message });
      throw e;
    }
  }

  /**
   * Best-effort transition that avoids failing the whole spawn flow if a retry
   * attempts to move "backwards" (e.g., provisioning -> configuring).
   */
  private async safeTransitionTo(
    deployment: InstanceType<typeof Deployment>,
    state: string,
    payload?: any
  ): Promise<void> {
    try {
      await deployment.transitionTo(state as any, payload);
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (msg.includes('Invalid state transition')) {
        logger.warn('Ignoring invalid state transition (safeTransitionTo)', {
          from: (deployment as any)?.status,
          to: state,
          error: msg,
        });
        return;
      }
      throw e;
    }
  }

  /**
   * Converts a host filesystem path into a Docker-friendly bind path.
   * On Windows, ensures forward slashes and a clean drive prefix (C:/...).
   */
  private toDockerBindPath(hostPath: string): string {
    const abs = path.isAbsolute(hostPath) ? hostPath : path.resolve(process.cwd(), hostPath);

    if (process.platform === 'win32') {
      const forward = abs.replace(/\\/g, '/');
      return forward.replace(/^([a-z]):\//, (_, d) => `${String(d).toUpperCase()}:/`);
    }

    return abs;
  }

  private isPortBindFailure(error: any): boolean {
    const msg = String(error?.message || '');
    return (
      msg.includes('Bind for 0.0.0.0:') &&
      (msg.includes('port is already allocated') || msg.includes('failed: port is already allocated'))
    );
  }

  private isPortAlreadyAllocatedError(error: any): boolean {
    const msg = String(error?.message || '');
    return msg.includes('port is already allocated') || this.isPortBindFailure(error);
  }

  async spawnAgent(
    deployment: InstanceType<typeof Deployment>,
    secrets: IDecryptedSecrets,
    spawnAttempt = 0
  ): Promise<string> {
    const MAX_ATTEMPTS = 5;

    const deploymentId = deployment._id.toString();
    const subdomain = deployment.subdomain;
    const containerName = `${CONTAINER_PREFIX}${deploymentId}`;

    logger.info('Spawning agent container', { deploymentId, subdomain, spawnAttempt });

    try {
      // Cleanup old container (same name)
      try {
        const oldContainer = this.docker.getContainer(containerName);
        const inspect = await oldContainer.inspect();
        if (inspect) {
          logger.warn(`Found zombie container ${containerName}. Killing it...`);
          await oldContainer.remove({ force: true });
        }
      } catch (e: any) {
        if (e?.statusCode !== 404) logger.error('Error clearing zombie:', e?.message);
      }

      await Deployment.updateOne(
        { _id: deploymentId },
        { $unset: { internalPort: '', containerId: '' } }
      );

      await this.safeTransitionTo(deployment, 'configuring', {
        provisioningStep: 'Allocating resources...',
      });

      // Port allocation
      const port = await portManager.allocatePort();
      const reserved = await portManager.atomicReservePort(deploymentId, port);

      if (!reserved) {
        logger.warn(`Atomic reservation failed. Forcing port ${port} assignment.`);
        await Deployment.updateOne({ _id: deploymentId }, { $set: { internalPort: port } });
      }

      await this.safeTransitionTo(deployment, 'configuring', {
        provisioningStep: 'Generating configuration...',
      });

      await this.prepareAgentConfig(deploymentId, subdomain, secrets, deployment.config);

      await this.safeTransitionTo(deployment, 'provisioning', { provisioningStep: 'Pulling image...' });
      await this.ensureImageExists(AGENT_IMAGE);

      await this.safeTransitionTo(deployment, 'provisioning', {
        provisioningStep: 'Starting container...',
      });

      const containerConfig = this.buildContainerConfig(containerName, port, deploymentId, secrets);

      const container = await this.docker.createContainer(containerConfig);
      const containerId = container.id;

      deployment.containerId = containerId;
      deployment.internalPort = port;
      await deployment.save();

      await container.start();

      await this.safeTransitionTo(deployment, 'starting', { provisioningStep: 'Health checking...' });
      this.startHealthChecks(deployment, port);

      return containerId;
    } catch (error: any) {
      logger.error('Spawn Error', { message: error?.message });

      try {
        await this.cleanupFailedDeployment(deployment);
      } catch (e: any) {
        logger.warn('cleanupFailedDeployment failed (continuing)', { error: e?.message });
      }

      const shouldRetry = this.isPortAlreadyAllocatedError(error);
      if (shouldRetry) {
        if (deployment.internalPort) {
          try {
            portManager.releasePort(deployment.internalPort);
          } catch (e: any) {
            logger.warn('Failed to release port (continuing)', {
              port: deployment.internalPort,
              error: e?.message,
            });
          }
        }

        try {
          deployment.internalPort = undefined;
          await deployment.save();
        } catch (e: any) {
          logger.warn('Failed to clear deployment internalPort (continuing)', { error: e?.message });
        }

        if (spawnAttempt + 1 >= MAX_ATTEMPTS) {
          await this.safeTransitionTo(deployment, 'error', {
            errorMessage:
              error?.message ||
              `Port bind failed after ${MAX_ATTEMPTS} attempts (port already allocated)`,
          });
          throw error;
        }

        logger.warn(`Port collision detected. Retrying...`, { attempt: spawnAttempt + 1 });
        return this.spawnAgent(deployment, secrets, spawnAttempt + 1);
      }

      await this.safeTransitionTo(deployment, 'error', {
        errorMessage: error?.message || 'Unknown error',
      });
      throw error;
    }
  }

  private async prepareAgentConfig(
    deploymentId: string,
    subdomain: string,
    secrets: IDecryptedSecrets,
    agentConfig: any
  ): Promise<void> {
    // IMPORTANT: uses BASE_DATA_PATH (writable), not /var/lib blindly
    const configDir = path.join(BASE_DATA_PATH, deploymentId, 'config');
    const dataDir = path.join(BASE_DATA_PATH, deploymentId, 'data');
    const workspaceDir = path.join(dataDir, 'workspace', 'memory');

    await fs.mkdir(workspaceDir, { recursive: true });

    const today = new Date().toISOString().split('T')[0];
    const memoryFile = path.join(workspaceDir, `${today}.md`);
    await fs.writeFile(memoryFile, `# Memory for ${today}\n\n`, { mode: 0o644 });

    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });

    // NOTE: The agent reads its config from OPENCLAW_CONFIG_PATH.
    // We intentionally write a stable filename so the runtime can mount it.
    const configPath = path.join(configDir, 'config.json');

    // Token is provided by the frontend during deployment create/update.
    // We fail fast if it's missing so we don't start an agent that can't be accessed.
    const gatewayToken = secrets.webUiToken;
    if (!gatewayToken) {
      throw new Error('Missing webUiToken (gateway auth token). Provide it from the frontend.');
    }

    let modelStr = agentConfig?.model || 'google/gemini-3-pro-preview';

    const modelMapping: Record<string, string> = {
      'google/gemini-1.5-flash': 'google/gemini-3-pro-preview',
      'google/gemini-1.5-pro': 'google/gemini-3-pro-preview',
      'google/gemini-2.0-flash-exp': 'google/gemini-3-pro-preview',
      'google/gemini-flash': 'google/gemini-3-pro-preview',
    };

    if (modelMapping[modelStr]) {
      const originalModel = modelStr;
      modelStr = modelMapping[modelStr];
      logger.info('Mapped model to catalog version', { from: originalModel, to: modelStr });
    }

    const openClawConfig = {
      agents: {
        defaults: {
          model: { primary: modelStr },
          workspace:
            process.platform === 'win32'
              ? '/root/.openclaw/workspace'
              : '/home/node/.openclaw/workspace',
        },
      },
      gateway: {
        port: AGENT_PORT,
        auth: { mode: 'token', token: gatewayToken },
      },
      channels: {
        telegram: secrets.telegramBotToken
          ? {
              enabled: true,
              botToken: secrets.telegramBotToken,
              dmPolicy: 'open',
              groupPolicy: 'open',
              allowFrom: ['*'],
            }
          : { enabled: false },
        discord: secrets.discordBotToken
          ? {
              enabled: true,
              token: secrets.discordBotToken,
              // No pairing flow: allow DMs directly.
              dm: { enabled: true, policy: 'open', allowFrom: ['*'] },
              groupPolicy: 'open',
              guilds: { '*': { requireMention: true } },
            }
          : { enabled: false },
      },
      plugins: {
        entries: {
          telegram: { enabled: !!secrets.telegramBotToken },
          discord: { enabled: !!secrets.discordBotToken },
        },
      },
    };

    await fs.writeFile(configPath, JSON.stringify(openClawConfig, null, 2), { mode: 0o600 });
    logger.info('Wrote config.json', { configPath, model: modelStr });

    const agentAuthDir = path.join(dataDir, 'agents', 'main', 'agent');
    await fs.mkdir(agentAuthDir, { recursive: true });

    const authProfiles: any = { profiles: {}, usageStats: {} };

    if (secrets.googleApiKey) {
      authProfiles.profiles['google:default'] = {
        type: 'api_key',
        provider: 'google',
        key: secrets.googleApiKey,
      };
      logger.info('Added Google API key to auth profile', {
        keyLength: secrets.googleApiKey.length,
        keyPrefix: secrets.googleApiKey.substring(0, 10),
      });
    }

    if (secrets.anthropicApiKey) {
      authProfiles.profiles['anthropic:default'] = {
        type: 'api_key',
        provider: 'anthropic',
        key: secrets.anthropicApiKey,
      };
      logger.info('Added Anthropic API key to auth profile');
    }

    if (secrets.openaiApiKey) {
      authProfiles.profiles['openai:default'] = {
        type: 'api_key',
        provider: 'openai',
        key: secrets.openaiApiKey,
      };
      logger.info('Added OpenAI API key to auth profile');
    }

    const authProfilePath = path.join(agentAuthDir, 'auth-profiles.json');
    await fs.writeFile(authProfilePath, JSON.stringify(authProfiles, null, 2), { mode: 0o600 });

    const legacyAuthDir = path.join(dataDir, 'agent');
    await fs.mkdir(legacyAuthDir, { recursive: true });
    const legacyAuthPath = path.join(legacyAuthDir, 'auth-profiles.json');
    await fs.writeFile(legacyAuthPath, JSON.stringify(authProfiles, null, 2), { mode: 0o600 });

    if (process.platform !== 'win32') {
      try {
        await fs.chown(configDir, 1000, 1000);
        await fs.chown(dataDir, 1000, 1000);
        await fs.chown(agentAuthDir, 1000, 1000);
        await fs.chown(authProfilePath, 1000, 1000);
        await fs.chown(legacyAuthDir, 1000, 1000);
        await fs.chown(legacyAuthPath, 1000, 1000);
      } catch (e) {
        logger.warn('Failed to chown directories', { error: (e as Error).message });
      }
    }

    logger.info('Agent config preparation complete', {
      baseDataPath: BASE_DATA_PATH,
      configDir,
      dataDir,
    });
  }

  private buildContainerConfig(
    name: string,
    hostPort: number,
    deploymentId: string,
    secrets: IDecryptedSecrets
  ): ContainerConfig {
    const hostConfigPath = this.toDockerBindPath(path.join(BASE_DATA_PATH, deploymentId, 'config'));
    const hostDataPath = this.toDockerBindPath(path.join(BASE_DATA_PATH, deploymentId, 'data'));

    const internalDataPath =
      process.platform === 'win32' ? '/root/.openclaw' : '/home/node/.openclaw';
    const safeToken = secrets.webUiToken || 'fallback-dev-token-xyz';

    const envVars = [
      `OPENCLAW_CONFIG_PATH=/config/config.json`,
      `DEPLOYMENT_ID=${deploymentId}`,
      `NODE_ENV=production`,
      `OPENCLAW_GATEWAY_TOKEN=${safeToken}`,
      `NODE_OPTIONS=--max-old-space-size=1536`,
    ];

    if (secrets.googleApiKey) {
      envVars.push(`GOOGLE_API_KEY=${secrets.googleApiKey}`);
      envVars.push(`GOOGLE_GENAI_API_KEY=${secrets.googleApiKey}`);
      logger.info('Added Google API key to container env vars');
    }

    if (secrets.anthropicApiKey) envVars.push(`ANTHROPIC_API_KEY=${secrets.anthropicApiKey}`);
    if (secrets.openaiApiKey) envVars.push(`OPENAI_API_KEY=${secrets.openaiApiKey}`);
    if (secrets.telegramBotToken) envVars.push(`TELEGRAM_BOT_TOKEN=${secrets.telegramBotToken}`);
    if (secrets.discordBotToken) envVars.push(`DISCORD_BOT_TOKEN=${secrets.discordBotToken}`);

    logger.info('Container config', {
      baseDataPath: BASE_DATA_PATH,
      hostConfigPath,
      hostDataPath,
      internalDataPath,
      binds: [`${hostConfigPath}:/config:rw`, `${hostDataPath}:${internalDataPath}:rw`],
    });

    const portBindingEntry: any = { HostPort: hostPort.toString() };
    if (process.platform === 'win32') portBindingEntry.HostIp = '127.0.0.1';

    return {
      Image: AGENT_IMAGE,
      name,
      User: process.platform === 'win32' ? '0' : undefined,
      Env: envVars,
      HostConfig: {
        Binds: [`${hostConfigPath}:/config:rw`, `${hostDataPath}:${internalDataPath}:rw`],
        PortBindings: { [`${AGENT_PORT}/tcp`]: [portBindingEntry] },
        Memory: MEMORY_LIMIT,
        NanoCpus: CPU_LIMIT,
        RestartPolicy: { Name: 'on-failure', MaximumRetryCount: config.agent.maxRestarts },
      },
      ExposedPorts: { [`${AGENT_PORT}/tcp`]: {} },
    };
  }

  async stopContainer(deployment: InstanceType<typeof Deployment>): Promise<void> {
    if (!deployment.containerId) return;
    this.stopHealthChecks(deployment._id.toString());
    try {
      const container = this.docker.getContainer(deployment.containerId);
      await container.stop({ t: 30 });
      await this.safeTransitionTo(deployment, 'stopped');
    } catch (error: any) {
      if (error?.statusCode === 304 || error?.message?.includes('not running')) {
        await this.safeTransitionTo(deployment, 'stopped');
      } else {
        throw error;
      }
    }
  }

  async removeContainer(deployment: InstanceType<typeof Deployment>): Promise<void> {
    if (!deployment.containerId) return;
    this.stopHealthChecks(deployment._id.toString());
    try {
      const container = this.docker.getContainer(deployment.containerId);
      await container.remove({ force: true, v: true });
      await this.cleanupDataDirectory(deployment._id.toString());
      if (deployment.internalPort) portManager.releasePort(deployment.internalPort);
      deployment.containerId = undefined;
      deployment.internalPort = undefined;
      await deployment.save();
    } catch (error: any) {
      if (error?.statusCode === 404) return;
      throw error;
    }
  }

  async restartContainer(deployment: InstanceType<typeof Deployment>): Promise<void> {
    if (!deployment.containerId) {
      logger.info('Restart requested (clean spawn)...', { id: deployment._id });
      deployment.internalPort = undefined;
      await deployment.save();

      const secrets = await deployment.decryptSecrets();
      await this.spawnAgent(deployment, secrets);
      return;
    }

    await this.safeTransitionTo(deployment, 'restarting');
    try {
      const container = this.docker.getContainer(deployment.containerId);

      try {
        await container.inspect();
      } catch (e: any) {
        if (e?.statusCode === 404) {
          logger.warn('Container missing. Respawning...', { id: deployment._id });
          deployment.containerId = undefined;
          deployment.internalPort = undefined;
          await deployment.save();

          const secrets = await deployment.decryptSecrets();
          await this.spawnAgent(deployment, secrets);
          return;
        }
        throw e;
      }

      await container.restart({ t: 30 });
      if (deployment.internalPort) this.startHealthChecks(deployment, deployment.internalPort);
    } catch (error: any) {
      await this.safeTransitionTo(deployment, 'error', { errorMessage: error?.message });
      throw error;
    }
  }

  async getContainerLogs(deployment: InstanceType<typeof Deployment>, tail = 100): Promise<string> {
    if (!deployment.containerId) return 'No container available';
    try {
      const container = this.docker.getContainer(deployment.containerId);
      const logs = await container.logs({ stdout: true, stderr: true, tail, timestamps: true });
      return logs.toString('utf-8');
    } catch (error: any) {
      return `Error fetching logs: ${error?.message}`;
    }
  }

  async listContainers(): Promise<Docker.ContainerInfo[]> {
    const containers = await this.docker.listContainers({ all: true });
    return containers.filter((c) => c.Names.some((name) => name.startsWith(`/${CONTAINER_PREFIX}`)));
  }

  async getContainerStats(containerId: string): Promise<{ cpu: number; memory: number }> {
    try {
      const container = this.docker.getContainer(containerId);
      await container.stats({ stream: false });
      return { cpu: 0, memory: 0 };
    } catch {
      return { cpu: 0, memory: 0 };
    }
  }

  private async ensureImageExists(image: string): Promise<void> {
    const images = await this.docker.listImages({ filters: { reference: [image] } as any });
    if (images.length > 0) return;

    const stream = await this.docker.pull(image);
    await new Promise((resolve, reject) => {
      this.docker.modem.followProgress(stream, (err: any) => (err ? reject(err) : resolve(true)));
    });
  }

  private startHealthChecks(deployment: InstanceType<typeof Deployment>, port: number): void {
    const id = deployment._id.toString();
    this.stopHealthChecks(id);
    const interval = setInterval(async () => {
      const healthy = await this.checkContainerHealth(port);
      if (healthy) {
        clearInterval(interval);
        await this.safeTransitionTo(deployment, 'healthy');
      }
    }, 2000);
    this.healthCheckIntervals.set(id, interval);
  }

  private stopHealthChecks(id: string): void {
    const interval = this.healthCheckIntervals.get(id);
    if (interval) {
      clearInterval(interval);
      this.healthCheckIntervals.delete(id);
    }
  }

  private async checkContainerHealth(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      const onError = () => {
        socket.destroy();
        resolve(false);
      };
      socket.setTimeout(2000);
      socket.on('timeout', onError);
      socket.on('error', onError);
      socket.connect(port, '127.0.0.1', () => {
        socket.end();
        resolve(true);
      });
    });
  }

  private async cleanupFailedDeployment(deployment: InstanceType<typeof Deployment>): Promise<void> {
    if (deployment.containerId) {
      await this.removeContainer(deployment);
    }
  }

  private async cleanupDataDirectory(id: string): Promise<void> {
    try {
      await fs.rm(path.join(BASE_DATA_PATH, id), { recursive: true, force: true });
    } catch {}
  }
}

export const dockerService = new DockerService();
export default dockerService;
