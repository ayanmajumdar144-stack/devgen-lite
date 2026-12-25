import { AdbBridge } from '../device/adb-bridge.js';

/** On-device deployment target for one precompiled helper DEX shipped inside this package. */
interface DexDeployment {
  /** Android path the DEX is written to; its trailing file name is what the on-device probe looks for. */
  remotePath: string;
  /** Base64 payload of the precompiled DEX. */
  base64: string;
}

/**
 * Deploys a precompiled helper DEX to a device once and remembers which devices already carry it.
 *
 * Thread-safe: concurrent calls for the same device wait for the first deployment instead of racing
 * it. A device is marked deployed only after an `ls -l` probe reports a file of exactly this
 * payload's byte size, so an interrupted or truncated deployment is retried on the next call. Both
 * the probed file name and size are derived from the payload, so neither can drift from what is
 * actually written.
 */
export class DexDeployer {
  private readonly deployedSerials = new Set<string>();
  private readonly deploymentLocks = new Map<string, Promise<void>>();
  private readonly fileName: string;
  private readonly byteSize: number;

  constructor(private readonly deployment: DexDeployment) {
    this.fileName = deployment.remotePath.split('/').pop() ?? '';
    this.byteSize = Buffer.from(deployment.base64, 'base64').length;
  }

  /** Ensures the DEX is present on the target device; concurrent calls share one deployment. */
  async ensureDeployed(bridge: AdbBridge, serial: string): Promise<void> {
    // Fast path: already deployed
    if (this.deployedSerials.has(serial)) {
      return;
    }

    // Check if deployment is in progress
    const existingLock = this.deploymentLocks.get(serial);
    if (existingLock) {
      return existingLock;
    }

    // Create new deployment promise
    const deploymentPromise = (async () => {
      try {
        // Double-check after acquiring lock
        if (this.deployedSerials.has(serial)) {
          return;
        }

        const verifySize = async (): Promise<boolean> => {
          try {
            const check = await bridge.executeShell(serial, `ls -l ${this.deployment.remotePath} 2>/dev/null`);
            if (!check.includes(this.fileName)) return false;
            const tokens = check.trim().split(/\s+/);
            return tokens.some((token) => /^\d+$/.test(token) && Number(token) === this.byteSize);
          } catch {
            return false;
          }
        };

        // Check if already deployed on device
        if (await verifySize()) {
          this.deployedSerials.add(serial);
          return;
        }

        // Deploy the DEX file
        await bridge.executeShell(
          serial,
          `echo '${this.deployment.base64}' | base64 -d > ${this.deployment.remotePath} && chmod 644 ${this.deployment.remotePath}`
        );

        // Verify deployment with ls -l probe before marking deployed
        const verified = await verifySize();
        if (!verified) {
          throw new Error(
            `DEX deployment size verification failed for ${this.deployment.remotePath} on device ${serial} (expected ${this.byteSize} bytes)`
          );
        }
        this.deployedSerials.add(serial);
      } finally {
        // Always cleanup the lock
        this.deploymentLocks.delete(serial);
      }
    })();

    this.deploymentLocks.set(serial, deploymentPromise);
    return deploymentPromise;
  }

  /** Forgets the deployment of one device, or of every device when no serial is given. */
  clearDeploymentCache(serial?: string): void {
    if (serial) {
      this.deployedSerials.delete(serial);
    } else {
      this.deployedSerials.clear();
    }
  }
}
