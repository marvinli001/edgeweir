import { ORPCError } from "@orpc/server";
import {
  archiveTemplate,
  enqueueTemplates,
  getRun,
  getTemplate,
  listRuns,
  listTemplates,
  previewTemplates,
  restoreItem,
  resumeRun,
  retryItem,
  saveTemplate,
} from "../../services/site-templates";
import { exportSnapshot, templateResources } from "../../services/template-snapshot";
import { authed } from "../base";

const api = authed.siteTemplates.use(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    // Unknown property names and record keys can themselves contain private input.
    if (error instanceof ORPCError && error.code === "BAD_REQUEST")
      throw new ORPCError("BAD_REQUEST", { message: "invalid template input" });
    throw error;
  }
});
export const siteTemplatesRouter = {
  list: api.list.handler(({ context }) => listTemplates(context.app.db)),
  get: api.get.handler(({ context, input }) => getTemplate(context.app.db, input.id)),
  create: api.create.handler(({ context, input }) => saveTemplate(context, input)),
  update: api.update.handler(({ context, input }) => saveTemplate(context, input)),
  archive: api.archive.handler(({ context, input }) => archiveTemplate(context, input)),
  restoreVersion: api.restoreVersion.handler(({ context, input }) => saveTemplate(context, input)),
  exportSnapshot: api.exportSnapshot.handler(({ context, input }) =>
    exportSnapshot(context.app, input),
  ),
  resources: api.resources.handler(({ context, input }) =>
    templateResources(context.app, input.id),
  ),
  preview: api.preview.handler(({ context, input }) => previewTemplates(context, input)),
  start: api.start.handler(async ({ context, input }) =>
    resumeRun(context, await enqueueTemplates(context, input), true),
  ),
  apply: api.apply.handler(async ({ context, input }) =>
    resumeRun(context, await enqueueTemplates(context, input)),
  ),
  runs: api.runs.handler(({ context }) => listRuns(context)),
  run: api.run.handler(({ context, input }) => getRun(context, input.id)),
  resume: api.resume.handler(({ context, input }) => resumeRun(context, input.id)),
  retry: api.retry.handler(({ context, input }) => retryItem(context, input.id, input.target)),
  restore: api.restore.handler(({ context, input }) =>
    restoreItem(context, input.id, input.siteId),
  ),
};
