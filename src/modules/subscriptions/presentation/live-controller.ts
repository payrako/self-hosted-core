import {
  Controller,
  Get,
  Post,
  Body,
  HttpCode,
  Param,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { Managers } from "../../../transport/http/managers";
import { merchantBearer } from "../../../transport/http/merchant";
import {
  SubscriptionAdmin,
  SubscriptionPanel,
  SubscriptionReply,
  SubscriptionQuery,
  SubscriptionPage,
  SubscriptionLink,
  SubscriptionDetail,
  SubscriptionInput,
  SubscriptionChange,
  SubscriptionPayer,
  SubscriptionConsent,
} from "../../../transport/v1/subscriptions";
import { LiveSubscriptions } from "../application/live-service";
@Controller("v1/merchant/subscriptions")
export class SubscriptionController {
  constructor(private readonly service: LiveSubscriptions) {}
  @Get() async list(@Req() req: Request, @Query() query: unknown) {
    const scope = await this.service.grant(merchantBearer(req)),
      q = SubscriptionQuery.parse(query);
    return SubscriptionPage.parse(
      await this.service.list(scope, { ...q, limit: Number(q.limit ?? 20) }),
    );
  }
  @Get(":id") async get(@Req() req: Request, @Param("id") id: string) {
    return SubscriptionDetail.parse(
      await this.service.get(
        await this.service.grant(merchantBearer(req)),
        z.uuid().parse(id),
      ),
    );
  }
  @Post() @HttpCode(200) async create(
    @Req() req: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.service.create(
      await this.service.grant(merchantBearer(req)),
      SubscriptionInput.parse(body),
      req.get("idempotency-key") ?? "",
    );
    res.setHeader("Idempotency-Replayed", String(r.replayed));
    return SubscriptionLink.parse(r.subscription);
  }
  @Post(":id/change") @HttpCode(200) async change(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.service.change(
      await this.service.grant(merchantBearer(req)),
      z.uuid().parse(id),
      SubscriptionChange.parse(body),
      req.get("idempotency-key") ?? "",
    );
    res.setHeader("Idempotency-Replayed", String(r.replayed));
    return SubscriptionDetail.parse(r.subscription);
  }
}
@Controller("v1/live/subscriptions")
export class SubscriptionAdminController {
  constructor(
    private readonly service: LiveSubscriptions,
    private readonly managers: Managers,
  ) {}
  @Get() async panel() {
    return SubscriptionPanel.parse(await this.service.panel({ limit: 15 }));
  }
  @Post() @HttpCode(200) async change(@Body() body: unknown) {
    const { person } = this.managers.current();
    await this.managers.limit(person);
    const c = SubscriptionAdmin.parse(body),
      admin = { kind: "admin" } as const;
    if (c.action === "search")
      return SubscriptionPanel.parse(
        await this.service.panel({ ...c, limit: 15 }),
      );
    if (c.action === "detail")
      return SubscriptionDetail.parse(await this.service.get(admin, c.id));
    await this.managers.confirm(c.password, c.factor);
    if (c.action === "link")
      return SubscriptionLink.parse(await this.service.recover(c.id));
    if (c.action === "create")
      return SubscriptionLink.parse(
        (await this.service.create(admin, c.input, c.key)).subscription,
      );
    if (c.action === "change")
      return SubscriptionDetail.parse(
        (await this.service.change(admin, c.id, c.input, c.key)).subscription,
      );
    await this.service.configure(c);
    return SubscriptionReply.parse({ ok: true });
  }
}
@Controller("v1/checkout/subscription")
export class SubscriptionPayerController {
  constructor(private readonly service: LiveSubscriptions) {}
  @Get() async view(@Req() req: Request) {
    return SubscriptionPayer.parse(
      await this.service.payer(req.get("authorization")?.slice(7) ?? ""),
    );
  }
  @Post() @HttpCode(200) async approve(
    @Req() req: Request,
    @Body() body: unknown,
  ) {
    return SubscriptionPayer.parse(
      await this.service.payer(
        req.get("authorization")?.slice(7) ?? "",
        SubscriptionConsent.parse(body),
      ),
    );
  }
}
