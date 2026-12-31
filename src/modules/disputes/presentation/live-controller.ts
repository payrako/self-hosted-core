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
  DisputeDetail,
  DisputePage,
  DisputeQuery,
  DisputePanel,
  DisputeReply,
  DisputeAdmin,
  DefenseOptions,
  DecisionInput,
} from "../../../transport/v1/disputes";
import { LiveDisputes } from "../application/live-service";
@Controller("v1/merchant/disputes")
export class DisputeController {
  constructor(private readonly service: LiveDisputes) {}
  @Get() async list(@Req() req: Request, @Query() q: unknown) {
    const scope = await this.service.grant(merchantBearer(req)),
      filter = DisputeQuery.parse(q);
    return DisputePage.parse(
      await this.service.list(scope, {
        ...filter,
        limit: Number(filter.limit ?? 20),
      }),
    );
  }
  @Get(":id") async detail(@Req() req: Request, @Param("id") id: string) {
    return DisputeDetail.parse(
      await this.service.detail(
        await this.service.grant(merchantBearer(req)),
        z.uuid().parse(id),
      ),
    );
  }
  @Get(":id/requirements") async options(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return DefenseOptions.parse(
      await this.service.options(
        await this.service.grant(merchantBearer(req)),
        z.uuid().parse(id),
      ),
    );
  }
  @Post(":id/respond") @HttpCode(200) async respond(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const scope = await this.service.grant(merchantBearer(req));
    const result = await this.service.respond(
      scope,
      z.uuid().parse(id),
      req.get("idempotency-key") ?? "",
      DecisionInput.parse(body),
    );
    res.setHeader("Idempotency-Replayed", String(result.replayed));
    return DisputeDetail.parse(result.dispute);
  }
}
@Controller("v1/live/disputes")
export class DisputeAdminController {
  constructor(
    private readonly service: LiveDisputes,
    private readonly managers: Managers,
  ) {}
  @Get() async panel() {
    return DisputePanel.parse(await this.service.panel({ limit: 15 }));
  }
  @Post() @HttpCode(200) async change(@Body() body: unknown) {
    const { person } = this.managers.current();
    await this.managers.limit(person);
    const c = DisputeAdmin.parse(body),
      admin = { kind: "admin" } as const;
    if (c.action === "search")
      return DisputePanel.parse(await this.service.panel({ ...c, limit: 15 }));
    if (c.action === "detail")
      return DisputeDetail.parse(await this.service.detail(admin, c.id));
    if (c.action === "requirements")
      return DefenseOptions.parse(await this.service.options(admin, c.id));
    await this.managers.confirm(c.password, c.factor);
    if (c.action === "respond")
      return DisputeDetail.parse(
        (await this.service.respond(admin, c.id, c.key, c.input)).dispute,
      );
    await this.service.configure(c);
    return DisputeReply.parse({ ok: true });
  }
}
