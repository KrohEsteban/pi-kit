import type { ComposeManager } from "../infrastructure/compose-manager.js";
import type { SystemdManager } from "../infrastructure/systemd-manager.js";
import type { DoctorService } from "./doctor-service.js";
import type { DreamService } from "./dream-service.js";
import type { MemoryService } from "./memory-service.js";

export class Operations {
  public constructor(
    private readonly compose: ComposeManager,
    private readonly systemd: SystemdManager,
    private readonly doctorService: DoctorService,
    private readonly memoryService: MemoryService,
    private readonly dreamService: DreamService,
  ) {}

  public start(tunnel: boolean) {
    return this.compose.start(tunnel);
  }

  public stop() {
    return this.compose.stop();
  }

  public status() {
    return this.compose.status();
  }

  public restart(tunnel: boolean) {
    return this.compose.start(tunnel);
  }

  public serviceInstall() {
    return this.systemd.install();
  }

  public doctor() {
    return this.doctorService.check();
  }

  public memoryStatus() {
    return this.memoryService.status();
  }

  public dream() {
    return this.dreamService.run();
  }
}
