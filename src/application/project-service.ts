import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectDefinition, RuntimePaths } from "../domain/config.js";
import { AppError } from "../domain/errors.js";
import { readProjects, saveProjects } from "../infrastructure/runtime-config.js";

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export class ProjectService {
  public constructor(private readonly paths: RuntimePaths) {}

  public list(): ProjectDefinition[] {
    return readProjects(this.paths);
  }

  public add(id: string, path: string, repository?: string): ProjectDefinition {
    const projectId = id.trim();
    if (!PROJECT_ID_PATTERN.test(projectId)) {
      throw new AppError("invalid_project_id", "Project id must match ^[a-z0-9][a-z0-9._-]*$", 400);
    }
    const resolvedPath = resolve(path.trim());
    if (path.trim() === "" || !existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
      throw new AppError("project_path_missing", `Project path must be an existing directory: ${resolvedPath}`, 400);
    }
    const projects = readProjects(this.paths);
    if (projects.some((project) => project.id === projectId)) {
      throw new AppError("project_exists", `Project "${projectId}" already exists`, 409);
    }
    const repo = repository?.trim();
    const project: ProjectDefinition = {
      id: projectId,
      path: resolvedPath,
      repository: repo === undefined || repo === "" ? null : repo,
    };
    saveProjects(this.paths, [...projects, project]);
    return project;
  }

  public remove(id: string): ProjectDefinition {
    const projects = readProjects(this.paths);
    const index = projects.findIndex((project) => project.id === id.trim());
    if (index < 0) throw new AppError("project_not_found", `Project "${id}" not found`, 404);
    const [removed] = projects.splice(index, 1);
    if (removed === undefined) throw new AppError("project_not_found", `Project "${id}" not found`, 404);
    saveProjects(this.paths, projects);
    return removed;
  }
}
