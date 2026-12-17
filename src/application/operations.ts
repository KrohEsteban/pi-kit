import type { ComposeManager } from "../infrastructure/compose-manager.js";
import type { SystemdManager } from "../infrastructure/systemd-manager.js";
import type { DoctorService } from "./doctor-service.js";
import type { DreamService } from "./dream-service.js";
import type { MemoryService } from "./memory-service.js";
import type { TaskService } from "./task-service.js";
import type { ProjectService } from "./project-service.js";
import type { BackupService } from "./backup-service.js";

export class Operations {
  public constructor(
    private readonly compose: ComposeManager,
    private readonly systemd: SystemdManager,
    private readonly doctorService: DoctorService,
    private readonly memoryService: MemoryService,
    private readonly dreamService: DreamService,
    private readonly taskService: TaskService,
    private readonly projectService: ProjectService,
    private readonly backupService: BackupService,
  ) {}

  public async start(tunnel: boolean) {
    const engine = await this.systemd.install();
    const compose = await this.compose.start(tunnel);
    return { ...compose, engine };
  }

  public stop() {
    return this.compose.stop();
  }

  public status() {
    return this.compose.status();
  }

  public async restart(tunnel: boolean) {
    const engine = await this.systemd.restartEngine();
    const compose = await this.compose.start(tunnel);
    return { ...compose, engine };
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

  public listTasks() {
    return this.taskService.listTasks();
  }

  public getTask(id: string) {
    return this.taskService.getTask(id);
  }

  public async approveTask(id: string) {
    this.taskService.approve(id);
    await this.taskService.waitForIdle();
    return this.taskService.getTask(id);
  }

  public approveTaskQueued(id: string) {
    this.taskService.approve(id);
    return this.taskService.getTask(id);
  }

  public cancelTask(id: string) {
    return this.taskService.cancel(id);
  }

  public publishTask(id: string) {
    return this.taskService.publishIssue(id);
  }

  public listProjects() {
    return this.projectService.list();
  }

  public addProject(id: string, path: string, repository?: string) {
    return this.projectService.add(id, path, repository);
  }

  public removeProject(id: string) {
    return this.projectService.remove(id);
  }

  public backup(destination?: string) {
    return this.backupService.create(destination);
  }
}
