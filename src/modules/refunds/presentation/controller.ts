import {
  Body,
  Controller,
  Get,
  Post,
  HttpCode,
  Param,
  Req,
  Res,
  Query,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { LiveRefunds } from "../application/service";
import { merchantBearer } from "../../../transport/http/merchant";
import { Managers } from "../../../transport/http/managers";
import {
  RefundInput,
  RefundAdmin,
  RefundView,
  RefundBalance,
  RefundQuery,
  RefundPage,
  RefundPanel,
  RefundReply,
} from "../../../transport/v1/refunds";
@Controller("v1/merchant")
export class RefundController {
  constructor(private readonly service: LiveRefunds) {}
  @Post("refunds")
  @HttpCode(200)
  async submit(
    @Req() req: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const scope = await this.service.grant(merchantBearer(req), "refunds");
    const result = await this.service.submit(
      scope,
      req.get("idempotency-key") ?? "",
      RefundInput.parse(body),
    );
    res.setHeader("Idempotency-Replayed", String(result.replayed));
    return RefundView.parse(result.refund);
  }
  @Get("refunds")
  async list(@Req() req: Request, @Query() query: unknown) {
    const scope = await this.service.grant(merchantBearer(req), "read");
    const q = RefundQuery.parse(query);
    return RefundPage.parse(
      await this.service.list(scope, { ...q, limit: Number(q.limit ?? 20) }),
    );
  }
  @Get("refunds/:id")
  async get(@Req() req: Request, @Param("id") id: string) {
    return RefundView.parse(
      await this.service.get(
        await this.service.grant(merchantBearer(req), "read"),
        z.uuid().parse(id),
      ),
    );
  }
  @Get("payments/:id/refund-balance")
  async balance(@Req() req: Request, @Param("id") id: string) {
    return RefundBalance.parse(
      await this.service.balance(
        await this.service.grant(merchantBearer(req), "read"),
        z.uuid().parse(id),
      ),
    );
  }
}
@Controller("v1/live/refunds")
export class RefundAdminController {
  constructor(
    private readonly service: LiveRefunds,
    private readonly managers: Managers,
  ) {}
  @Get() async panel() {
    return RefundPanel.parse(await this.service.panel());
  }
  @Post() @HttpCode(200) async change(@Body() body: unknown) {
    const { person } = this.managers.current();
    const c = RefundAdmin.parse(body);
    const admin = { kind: "admin" } as const;
    await this.managers.limit(person);
    if (c.action === "search")
      return RefundPanel.parse(await this.service.panel(c.query, c.after));
    if (c.action === "history")
      return RefundPage.parse(
        await this.service.list(admin, {
          paymentId: c.paymentId,
          after: c.after,
          limit: 15,
        }),
      );
    if (c.action === "refresh")
      return RefundView.parse(await this.service.refresh(admin, c.id));
    await this.managers.confirm(c.password, c.factor);
    if (c.action === "submit")
      return RefundView.parse(
        (await this.service.submit(admin, c.key, c.input, c.expected)).refund,
      );
    await this.service.configure(c);
    return RefundReply.parse({ ok: true });
  }
}
