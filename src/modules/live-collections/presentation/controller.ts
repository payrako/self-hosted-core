import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  type RawBodyRequest,
} from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import { protocol } from "../../../transport/v1/hosted";
import {
  RoutingCommand,
  RoutingSnapshot,
  RoutingReply,
} from "../../../transport/v1/live-routing";
import {
  MonitorCommand,
  MonitorSnapshot,
  MonitorReply,
} from "../../../transport/v1/live-monitor";
import { Managers } from "../../../transport/http/managers";
import { LiveCollections, LiveRouting, LiveMonitor } from "../public-api";

export abstract class LiveServices {
  abstract requireApproval(tenant: string): void;
  abstract for(provider: string): LiveCollections;
}
@Controller()
export class LiveController {
  constructor(
    private readonly monitor: LiveMonitor,
    private readonly routing: LiveRouting,
    private readonly services: LiveServices,
    private readonly managers: Managers,
  ) {}
  @Get("health") health() {
    return { ok: true };
  }
  @Get("v1/live/monitor")
  async monitorSnapshot() {
    const { tenant } = this.managers.current();
    return MonitorSnapshot.parse(
      JSON.parse(JSON.stringify(await this.monitor.snapshot(tenant))),
    );
  }
  @Post("v1/live/monitor")
  @HttpCode(200)
  async monitorChange(@Body() body: unknown) {
    const { tenant, person } = this.managers.current();
    const command = MonitorCommand.parse(body);
    if (command.action === "history")
      return MonitorSnapshot.parse(
        JSON.parse(
          JSON.stringify(await this.monitor.snapshot(tenant, command)),
        ),
      );
    await this.managers.limit(person);
    if ("password" in command)
      await this.managers.confirm(command.password, command.factor);
    return MonitorReply.parse(await this.monitor.change(tenant, command));
  }
  @Get("v1/live/routing")
  async routes() {
    const { tenant } = this.managers.current();
    return RoutingSnapshot.parse(
      JSON.parse(JSON.stringify(await this.routing.snapshot(tenant))),
    );
  }
  @Post("v1/live/routing")
  @HttpCode(200)
  async route(@Body() body: unknown) {
    const { tenant, digest, person } = this.managers.current();
    const c = RoutingCommand.parse(body);
    await this.managers.limit(person);
    if (c.action === "prepare" || c.action === "confirm")
      this.services.requireApproval(tenant);
    if ("password" in c) await this.managers.confirm(c.password, c.factor);
    switch (c.action) {
      case "publish":
        await this.routing.publish(tenant, c.version, c.policy);
        break;
      case "preview":
        return RoutingReply.parse(
          await this.routing.preview(tenant, c.policy, c.order),
        );
      case "prepare":
        return RoutingReply.parse(
          await this.routing.prepare(tenant, digest, c.version, c.order),
        );
      case "confirm":
        await this.routing.confirm(tenant, digest, c.ticket);
        break;
    }
    return { ok: true };
  }
  @Get("v1/live/:provider")
  async list(@Param("provider") provider: string) {
    const { tenant } = this.managers.current();
    const service = this.services.for(provider);
    const snapshot = await service.snapshot(service.scope(tenant, provider));
    return protocol(provider).snapshot.parse(
      JSON.parse(JSON.stringify(snapshot)),
    );
  }
  @Post("v1/live/:provider")
  @HttpCode(200)
  async execute(@Param("provider") provider: string, @Body() body: unknown) {
    const { tenant, digest, person } = this.managers.current();
    const service = this.services.for(provider);
    const scope = service.scope(tenant, provider);
    const contract = protocol(provider);
    const c = contract.command.parse(body);
    await this.managers.limit(person);
    if (c.action === "prepare" || c.action === "confirm")
      this.services.requireApproval(tenant);
    if ("password" in c) await this.managers.confirm(c.password, c.factor);
    switch (c.action) {
      case "discover": {
        const { action, version, ...keys } = c;
        return contract.reply.parse(
          await service.discover(scope, digest, version, keys),
        );
      }
      case "configure":
        await service.configure(scope, digest, c.ticket, c.storeId, {
          successUrl: c.successUrl,
          errorUrl:
            "errorUrl" in c && typeof c.errorUrl === "string"
              ? c.errorUrl
              : c.successUrl,
          webhookSecret: c.webhookSecret,
        });
        break;
      case "verify":
        await service.verify(scope, c.version);
        break;
      case "remove":
        await service.remove(scope, c.version);
        break;
      case "prepare":
        return contract.reply.parse(
          await service.prepare(scope, digest, c.version, {
            method: c.method,
            phone: "phone" in c ? c.phone : undefined,
            currency: "currency" in c ? c.currency : "XOF",
            amount: c.amount,
            orderId: c.orderId,
          }),
        );
      case "confirm":
        await service.confirm(scope, digest, c.ticket);
        break;
      case "check":
        await service.reconcile(scope, c.id, true, c.requestId);
        break;
    }
    return { ok: true };
  }
  @Post("hooks/live/:tenant/:provider")
  @HttpCode(200)
  async hook(
    @Req() req: RawBodyRequest<Request>,
    @Param("tenant") tenant: string,
    @Param("provider") provider: string,
  ) {
    assert(req.rawBody && !req.get("content-encoding"), "invalid_request");
    await this.services.for(provider).receive({
      tenant: z.uuid().parse(tenant),
      provider,
      raw: req.rawBody,
      headers: req.headers,
    });
    return { ok: true };
  }
}
