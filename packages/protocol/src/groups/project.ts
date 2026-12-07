import { Project } from "@opencode/schema/project"
import { Context, Schema, SchemaGetter, Struct } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, OpenApi } from "effect/http-api"
import { LocationQuery, locationQueryOpenApi } from "./location.js"
import { ProjectNotFoundError, ServiceUnavailableError } from "../errors.js"

const root = "/api/project"
const UpdatePayload = Schema.Struct(Struct.omit(Project.UpdateInput.fields, ["projectID"]))
const BooleanFromString = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === "true"),
    encode: SchemaGetter.transform((value): "true" | "false" => (value ? "true" : "false")),
  }),
)

export const makeProjectGroup = <LocationId extends HttpApiMiddleware.AnyId, LocationService>(
  locationMiddleware: Context.Key<LocationId, LocationService>,
) =>
  HttpApiGroup.make("server.project")
    .add(
      HttpApiEndpoint.get("project.list", root, {
        query: Schema.Struct({
          archived: BooleanFromString.pipe(Schema.optional).annotateKey({
            description: "Set to true to include archived projects.",
          }),
        }),
        success: Schema.Array(Project.Info),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "project.list",
          summary: "List projects",
          description: "List known projects. Archived projects are excluded unless archived=true.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.patch("project.update", `${root}/:projectID`, {
        params: { projectID: Project.ID },
        payload: UpdatePayload,
        success: Project.Info,
        error: ProjectNotFoundError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "project.update",
          summary: "Update project",
          description: "Update the project canonical directory, display metadata, and workspace commands.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.post("project.logo", "/api/experimental/project/logo", {
        query: LocationQuery,
        payload: Schema.Struct({
          source: Schema.Literals(["find", "codex"]),
          name: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
        }),
        success: Schema.Struct({ url: Schema.NullOr(Schema.String) }),
        error: ServiceUnavailableError,
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "experimental.project.logo",
            summary: "Find a project logo or generate one with Codex",
            description: "Experimental: may change without compatibility guarantees.",
          }),
        ),
    )
    .annotateMerge(
      OpenApi.annotations({
        title: "project",
        description: "Project routes.",
      }),
    )
