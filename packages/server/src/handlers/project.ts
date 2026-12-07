import { Location } from "@opencode/core/location"
import { EnvironmentHost } from "@opencode/core/environment/host"
import { ProjectIcon } from "@opencode/core/project/icon"
import { CodexLogo } from "@opencode/core/project/codex-logo"
import { AppProcess } from "@opencode/util/process"
import { FSUtil } from "@opencode/util/fs-util"
import path from "node:path"
import { Project } from "@opencode/core/project"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { ProjectNotFoundError, ServiceUnavailableError } from "@opencode/protocol/errors"

export const ProjectHandler = HttpApiBuilder.group(Api, "server.project", (handlers) =>
  Effect.gen(function* () {
    const host = yield* EnvironmentHost.Service
    const fs = yield* FSUtil.Service
    const proc = yield* AppProcess.Service
    return handlers
      .handle("project.logo", ({ payload }) =>
        Effect.gen(function* () {
          const location = yield* Location.Service
          if (!host.available || location.workspaceID)
            return yield* new ServiceUnavailableError({
              message: "Project logo tools need a local project on this server.",
            })
          if (payload.source === "find") {
            const image = yield* ProjectIcon.discover(fs, location.directory)
            return { url: image?.url ?? null }
          }
          const url = yield* CodexLogo.generate(payload.name?.trim() || path.basename(location.directory)).pipe(
            Effect.provideService(FSUtil.Service, fs),
            Effect.provideService(AppProcess.Service, proc),
            Effect.mapError((error) => new ServiceUnavailableError({ service: "codex", message: error.message })),
          )
          return { url }
        }),
      )
      .handle("project.list", (ctx) => Project.Service.use((project) => project.list(ctx.query)))
      .handle("project.update", (ctx) =>
        Project.Service.use((project) =>
          project.update({ ...ctx.payload, projectID: ctx.params.projectID }).pipe(
            Effect.mapError(
              () =>
                new ProjectNotFoundError({
                  projectID: ctx.params.projectID,
                  message: `Project not found: ${ctx.params.projectID}`,
                }),
            ),
          ),
        ),
      )
  }),
)
