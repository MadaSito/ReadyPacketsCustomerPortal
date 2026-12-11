import { getRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { RequestContext } from "../../core/types.js";
import { adminProcedure, requireCapability, router, staffProcedure } from "../../trpc/trpc.js";
import { copyLogConnections, copyLogDetail, copyLogFilters, copyLogList } from "./copyLog.js";
import { orderCopyList, orderCopyNowInput, orderCopyRetry, orderLiveFilesInput } from "./orderCopies.js";
import { folderLinksInput, openFolderLinkInput } from "./orderFolderLinks.js";
import { orderFolderInput } from "./orderFolders.js";
import { saveOrderFolderTemplateInput } from "./orderFolderTemplate.js";
import { bulkRunInput, bulkStartInput } from "./orderFoldersBulk.js";
import { managedOrderInput, managedResyncInput, managedResyncScope, managedTargetUpdate } from "./managedFileSync.js";
import { earlierRootsInput, rootLayoutSwitchInput } from "./rootLayout.js";
import { storageAssignment, storageCreate, storageGet, storageList, storageTest, storageUpdate } from "./validation.js";

const admin = adminProcedure.use(requireCapability("storage.manage"));
const copyReader = adminProcedure.use(requireCapability("storage.copies.read"));
const withReq = <T>(req: RequestContext, fn: () => T): T => (getRequestContext() ? fn() : runWithRequestContext(req, fn));

export const storageRouter = router({
  orderFolderTemplate: router({
    get: adminProcedure.query(({ ctx }) => ctx.services.storageConnections.orderFolderTemplate.get(ctx.session)),
    save: admin.meta({ rateLimit: "api" }).input(saveOrderFolderTemplateInput)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.orderFolderTemplate.save(ctx.session, input, ctx.request.requestId)),
    workflowFolders: adminProcedure.use(requireCapability("workflows.manage"))
      .query(({ ctx }) => ctx.services.storageConnections.orderFolderTemplate.workflowFolders(ctx.session)),
  }),
  orderFolders: router({
    forOrder: staffProcedure.use(requireCapability("orders.read_all")).input(orderFolderInput)
      .query(({ ctx, input }) => withReq(ctx.request, () => ctx.services.storageConnections.orderFolders.forOrder(ctx.session, input))),
    ensureNow: staffProcedure.use(requireCapability("files.manage")).meta({ rateLimit: "expensive" }).input(orderFolderInput)
      .mutation(({ ctx, input }) => withReq(ctx.request, () => ctx.services.storageConnections.orderFolders.ensureNow(ctx.session, input, ctx.request.requestId))),
    // Increment 19 (R4/R5): "Open SharePoint folder". orders.read_all + files.manage; re-checked in the service.
    links: staffProcedure.use(requireCapability("orders.read_all")).use(requireCapability("files.manage")).meta({ rateLimit: "api" })
      .input(folderLinksInput)
      .query(({ ctx, input }) => withReq(ctx.request, () => ctx.services.storageConnections.orderFolders.links(ctx.session, input))),
    openLink: staffProcedure.use(requireCapability("orders.read_all")).use(requireCapability("files.manage")).meta({ rateLimit: "expensive" })
      .input(openFolderLinkInput)
      .mutation(({ ctx, input }) => withReq(ctx.request, () => ctx.services.storageConnections.orderFolders.openLink(ctx.session, input, ctx.request.requestId))),
    bulkStart: admin.meta({ rateLimit: "expensive" }).input(bulkStartInput)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.orderFolders.bulkStart(ctx.session, input, ctx.request.requestId)),
    bulkStatus: adminProcedure.query(({ ctx }) => ctx.services.storageConnections.orderFolders.bulkStatus(ctx.session)),
    bulkCancel: adminProcedure.meta({ rateLimit: "api" }).input(bulkRunInput)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.orderFolders.bulkCancel(ctx.session, input, ctx.request.requestId)),
  }),
  fileSync: router({
    listTargets: adminProcedure.use(requireCapability("workflows.manage"))
      .query(({ ctx }) => ctx.services.storageConnections.fileSync.listTargets(ctx.session)),
    health: admin.query(({ ctx }) => ctx.services.storageConnections.fileSync.health(ctx.session)),
    forOrder: staffProcedure.use(requireCapability("orders.read_all")).input(managedOrderInput)
      .query(({ ctx, input }) => ctx.services.storageConnections.fileSync.forOrder(ctx.session, input)),
    testTarget: admin.meta({ rateLimit: "expensive" }).input(storageTest)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.fileSync.testTarget(ctx.session, input, ctx.request.requestId)),
    setTarget: admin.meta({ rateLimit: "expensive" }).input(managedTargetUpdate)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.fileSync.setTarget(ctx.session, input, ctx.request.requestId)),
    previewResync: admin.meta({ rateLimit: "expensive" }).input(managedResyncScope)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.fileSync.previewResync(ctx.session, input)),
    resync: admin.meta({ rateLimit: "expensive" }).input(managedResyncInput)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.fileSync.resync(ctx.session, input, ctx.request.requestId)),
    // Increment 18 (R21/R31): "Use customer-ID folders for existing orders". Administrator, storage.manage, fresh step-up.
    rootLayoutStatus: admin.query(({ ctx }) => ctx.services.storageConnections.fileSync.rootLayoutStatus(ctx.session)),
    switchRootLayout: admin.meta({ rateLimit: "expensive" }).input(rootLayoutSwitchInput)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.fileSync.switchRootLayout(ctx.session, input, ctx.request.requestId)),
    earlierRoots: admin.meta({ rateLimit: "api" }).input(earlierRootsInput)
      .query(({ ctx, input }) => ctx.services.storageConnections.fileSync.earlierRoots(ctx.session, input)),
  }),
  copies: router({
    forOrder: staffProcedure.use(requireCapability("orders.read_all")).input(orderCopyList)
      .query(({ ctx, input }) => withReq(ctx.request, () => ctx.services.storageConnections.orderCopies.forOrder(ctx.session, input))),
    liveFiles: staffProcedure.use(requireCapability("files.manage")).meta({ rateLimit: "api" }).input(orderLiveFilesInput)
      .query(({ ctx, input }) => withReq(ctx.request, () => ctx.services.storageConnections.orderCopies.liveFiles(ctx.session, input))),
    copyNow: staffProcedure.use(requireCapability("files.manage")).meta({ rateLimit: "expensive" }).input(orderCopyNowInput)
      .mutation(({ ctx, input }) => withReq(ctx.request, () => ctx.services.storageConnections.orderCopies.copyNow(ctx.session, input, ctx.request.requestId))),
    retryOrderFile: staffProcedure.use(requireCapability("files.manage")).meta({ rateLimit: "expensive" }).input(orderCopyRetry)
      .mutation(({ ctx, input }) => withReq(ctx.request, () => ctx.services.storageConnections.orderCopies.retryOrderFile(ctx.session, input, ctx.request.requestId))),
    list: copyReader.input(copyLogList).query(({ ctx, input }) => ctx.services.storageConnections.copies.list(ctx.session, input)),
    detail: copyReader.input(copyLogDetail).query(({ ctx, input }) => ctx.services.storageConnections.copies.detail(ctx.session, input)),
    connections: copyReader.input(copyLogConnections).query(({ ctx, input }) => ctx.services.storageConnections.copies.connections(ctx.session, input)),
    exportCsv: copyReader.meta({ rateLimit: "expensive" }).input(copyLogFilters)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.copies.exportCsv(ctx.session, input)),
    retry: copyReader.use(requireCapability("backup.run")).meta({ rateLimit: "expensive" }).input(copyLogDetail)
      .mutation(({ ctx, input }) => ctx.services.storageConnections.copies.retry(ctx.session, input)),
  }),
  connections: router({
    list: admin.input(storageList).query(({ ctx, input }) => ctx.services.storageConnections.connections.list(ctx.session, input)),
    get: admin.input(storageGet).query(({ ctx, input }) => ctx.services.storageConnections.connections.get(ctx.session, input)),
    create: admin.input(storageCreate).mutation(({ ctx, input }) => ctx.services.storageConnections.connections.create(ctx.session, input)),
    update: admin.input(storageUpdate).mutation(({ ctx, input }) => ctx.services.storageConnections.connections.update(ctx.session, input)),
    test: admin.input(storageTest).mutation(({ ctx, input }) => ctx.services.storageConnections.connections.test(ctx.session, input)),
  }),
  assignments: router({
    list: admin.query(({ ctx }) => ctx.services.storageConnections.assignments.list(ctx.session)),
    set: admin.input(storageAssignment).mutation(({ ctx, input }) => ctx.services.storageConnections.assignments.set(ctx.session, input)),
  }),
});
