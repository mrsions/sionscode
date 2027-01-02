import { Artifact } from "@opencode/core/artifact"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import {
  ArtifactNotFoundError,
  FileNotFoundError,
  ForbiddenError,
  InvalidRequestError,
  ProviderNotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
} from "@opencode/protocol/errors"
import { Effect } from "effect"
import { type HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiSchema } from "effect/http-api"
import { ServerAuth } from "../auth"
import { explicitDirectory, locationErrors, requestRef, response } from "../location"
import { missingSession } from "./session-error"

/** `artifacts.*` in the `server.experimental` group. Every route needs experimental.artifacts in the resolved Location. */
export const makeArtifact = Effect.gen(function* () {
  const config = yield* ServerAuth.Config
  const locations = yield* LocationServiceMap.Service
  const sessions = yield* Session.Service
  const database = yield* Database.Service

  const resolveLocation = (
    request: HttpServerRequest.HttpServerRequest,
    options: {
      readonly location?: { readonly directory?: string; readonly workspace?: string }
      readonly sessionID?: Session.ID
      readonly artifactID?: Artifact.ID
    },
  ) =>
    Effect.gen(function* () {
      const requestedDir = explicitDirectory(request, options.location)
      if (requestedDir !== undefined) {
        return Location.Ref.make({ directory: AbsolutePath.make(requestedDir) })
      }
      if (options.sessionID !== undefined) {
        const session = yield* sessions.get(options.sessionID).pipe(Effect.mapError(missingSession))
        return session.location
      }
      if (options.artifactID !== undefined) {
        const directory = yield* Artifact.locate(database, options.artifactID)
        if (directory !== undefined) {
          return Location.Ref.make({ directory: AbsolutePath.make(directory) })
        }
      }
      return requestRef(request)
    })

  const inLocation = <A, E>(
    request: HttpServerRequest.HttpServerRequest,
    options: {
      readonly location?: { readonly directory?: string; readonly workspace?: string }
      readonly sessionID?: Session.ID
      readonly artifactID?: Artifact.ID
    },
    effect: Effect.Effect<A, E, Artifact.Service | Location.Service>,
  ) =>
    Effect.gen(function* () {
      const ref = yield* resolveLocation(request, options)
      return yield* effect.pipe(Effect.provide(locations.get(ref)), locationErrors)
    })

  const mapCommon = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.catchTags({
        "Artifact.DisabledError": (error: Artifact.DisabledError) =>
          Effect.fail(new ForbiddenError({ message: error.message })),
        "Artifact.NotFoundError": (error: Artifact.NotFoundError) =>
          Effect.fail(new ArtifactNotFoundError({ artifactID: error.artifactID, message: error.message })),
        "Artifact.ProviderNotFoundError": (error: Artifact.ProviderNotFoundError) =>
          Effect.fail(new ProviderNotFoundError({ providerID: error.providerID, message: error.message })),
        "Artifact.InvalidError": (error: Artifact.InvalidError) =>
          Effect.fail(
            new InvalidRequestError({ message: error.message, kind: "artifact_invalid", field: error.field }),
          ),
        "Artifact.ProviderError": (error: Artifact.ProviderError) =>
          Effect.fail(new ServiceUnavailableError({ message: error.message, service: error.providerID })),
        "Session.NotFoundError": (error: Session.NotFoundError) => Effect.fail(missingSession(error)),
      } as never),
    )

  // Preview URLs carry page state, not API selectors. Only use the artifact's stored directory.
  const inArtifact = <A, E>(artifactID: Artifact.ID, effect: Effect.Effect<A, E, Artifact.Service>) =>
    Effect.gen(function* () {
      const directory = yield* Artifact.locate(database, artifactID)
      if (directory === undefined)
        return yield* new ArtifactNotFoundError({ artifactID, message: "Artifact not found" })
      const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
      return yield* effect.pipe(Effect.provide(locations.get(ref)), locationErrors)
    }).pipe(mapCommon)

  const serve = (artifactID: Artifact.ID, route: string, request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const artifacts = yield* Artifact.Service
      const parsed = new URL(request.url, "http://localhost")
      const prefix = `/api/experimental/artifacts/${encodeURIComponent(artifactID)}/${route}`
      if (parsed.pathname === prefix) {
        yield* artifacts.info(artifactID)
        return HttpServerResponse.empty({
          status: 308,
          headers: { location: `${prefix}/${parsed.search}` },
        })
      }
      const subpath = extractViewSubpath(parsed.pathname, `${prefix}/`)
      const file = yield* artifacts.readLocalFile(artifactID, subpath).pipe(
        Effect.catchTag("Artifact.FileMissingError", (error) =>
          Effect.fail(new FileNotFoundError({ path: error.path, message: error.message })),
        ),
      )
      return HttpServerResponse.uint8Array(file.bytes, {
        status: 200,
        contentType: file.mime,
        headers: {
          "access-control-allow-origin": "*",
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer",
          "content-security-policy": "sandbox allow-scripts",
          "x-content-type-options": "nosniff",
        },
      })
    })

  return {
    providers: (
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.providers())
        }),
      ).pipe(mapCommon),

    list: (
      query: {
        readonly location?: { readonly directory?: string }
        readonly sessionID?: Session.ID
        readonly provider?: Artifact.ProviderID
      },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, sessionID: query.sessionID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.list({ sessionID: query.sessionID, provider: query.provider }))
        }),
      ).pipe(mapCommon),

    create: (
      query: { readonly location?: { readonly directory?: string } },
      payload: Artifact.CreateInput,
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, sessionID: payload.sessionID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.create(payload))
        }),
      ).pipe(mapCommon),

    get: (
      artifactID: Artifact.ID,
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, artifactID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.get(artifactID))
        }),
      ).pipe(mapCommon),

    update: (
      artifactID: Artifact.ID,
      query: { readonly location?: { readonly directory?: string } },
      payload: Artifact.UpdateInput,
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, sessionID: payload.sessionID, artifactID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          return yield* response(artifacts.update(artifactID, payload))
        }),
      ).pipe(mapCommon),

    remove: (
      artifactID: Artifact.ID,
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, artifactID },
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          yield* artifacts.remove(artifactID)
          return HttpApiSchema.NoContent.make()
        }),
      ).pipe(mapCommon),

    ticket: (artifactID: Artifact.ID) =>
      inArtifact(
        artifactID,
        Effect.gen(function* () {
          const artifacts = yield* Artifact.Service
          const info = yield* artifacts.info(artifactID)
          if (info.provider !== Artifact.LocalProviderID)
            return yield* new InvalidRequestError({ message: "Expected a local artifact", kind: "artifact_invalid", field: "provider" })
          return { data: { ticket: ServerAuth.issueArtifactTicket(config, artifactID) } }
        }),
      ),

    preview: (artifactID: Artifact.ID, ticket: string, request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        if (!ServerAuth.verifyArtifactTicket(ticket, artifactID, config))
          return yield* new UnauthorizedError({ message: "Invalid or expired artifact preview ticket" })
        return yield* inArtifact(artifactID, serve(artifactID, `preview/${ticket}`, request))
      }),

    view: (
      artifactID: Artifact.ID,
      query: { readonly location?: { readonly directory?: string } },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      inLocation(
        request,
        { location: query.location, artifactID },
        serve(artifactID, "view", request),
      ).pipe(mapCommon),
  }
})

function extractViewSubpath(pathname: string, prefix: string) {
  if (!pathname.startsWith(prefix)) return undefined
  const raw = pathname.slice(prefix.length)
  if (!raw) return undefined
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
