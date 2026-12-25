import { Hono } from "@hono/hono";
import authRoutes from "@/v1/auth.routes.ts";
import creatorRoutes from "@/v1/creators/index.ts";
import adminCreatorRoutes from "@/v1/admin/creators.routes.ts";
import adminRoutes from "@/v1/admin/index.ts";
import exploreRoutes from "@/v1/explore/index.ts";
import purchaseRoutes from "@/v1/explore/purchase.routes.ts";
import whitelistRoutes from "@/v1/creators/whitelist.routes.ts";
import whitelistAccessRoutes from "@/v1/whitelist-access.routes.ts";
import categoriesRoutes from "@/v1/categories.routes.ts";
import yggdrasilRoutes from "@/v1/yggdrasil/yggdrasil.routes.ts";
import adsRoutes from "@/v1/ads.routes.ts";
import skinsRoutes from "@/v1/skins.routes.ts";
import publicRoutes from "@/v1/public.routes.ts";
import workerAgentRoutes from "@/v1/worker-agent.routes.ts";

const v1Router = new Hono();

v1Router.route("/auth", authRoutes);
v1Router.route("/creators", creatorRoutes);
v1Router.route("/admin/creators", adminCreatorRoutes);
v1Router.route("/admin", adminRoutes);
v1Router.route("/explore", exploreRoutes);
v1Router.route("/explore", purchaseRoutes);
v1Router.route("/creators/whitelist", whitelistRoutes);
v1Router.route("/whitelist-access", whitelistAccessRoutes);
v1Router.route("/categories", categoriesRoutes);
v1Router.route("/yggdrasil", yggdrasilRoutes);
v1Router.route("/ads", adsRoutes);
v1Router.route("/skins", skinsRoutes);
v1Router.route("/public", publicRoutes);
v1Router.route("/worker-agent", workerAgentRoutes);

v1Router.get("/ping", (c) => c.body(null, 204));

export default v1Router;
