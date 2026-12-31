import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import { Managers } from "../../../transport/http/managers";
import { merchantBearer } from "../../../transport/http/merchant";
import { MerchantList } from "../../../transport/v1/merchant";
import {
  CheckoutInput,
  CheckoutSession,
  CheckoutLink,
  CheckoutPage,
  CheckoutConsent,
  PayerView,
  CheckoutSettings,
  CheckoutCommand,
} from "../../../transport/v1/checkout";
import { Checkouts } from "../public-api";

@Controller("v1/live/checkout")
export class CheckoutAdminController {
  constructor(
    private readonly service: Checkouts,
    private readonly managers: Managers,
  ) {}
  @Get() async settings() {
    return CheckoutSettings.parse(await this.service.settings());
  }
  @Post() @HttpCode(200) async change(@Body() body: unknown) {
    const { person } = this.managers.current();
    const { password, factor, ...command } = CheckoutCommand.parse(body);
    await this.managers.limit(person);
    await this.managers.confirm(password, factor);
    await this.service.change(command);
    return { ok: true };
  }
}
@Controller("v1/merchant/checkout-sessions")
export class CheckoutController {
  constructor(private readonly service: Checkouts) {}
  @Post() @HttpCode(200) async create(
    @Req() req: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { session, replayed } = await this.service.create(
      merchantBearer(req),
      req.get("idempotency-key") ?? "",
      CheckoutInput.parse(body),
    );
    res.setHeader("Idempotency-Replayed", String(replayed));
    return CheckoutLink.parse(session);
  }
  @Get() async list(@Req() req: Request, @Query() query: unknown) {
    const options = MerchantList.parse(query);
    return CheckoutPage.parse(
      await this.service.list(merchantBearer(req), {
        ...options,
        limit: Number(options.limit ?? 20),
      }),
    );
  }
  @Get(":id") async get(@Req() req: Request, @Param("id") id: string) {
    return CheckoutSession.parse(
      await this.service.get(merchantBearer(req), z.uuid().parse(id)),
    );
  }
  @Post(":id/cancel") @HttpCode(200) async cancel(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    z.strictObject({}).parse(body);
    return CheckoutSession.parse(
      await this.service.cancel(merchantBearer(req), z.uuid().parse(id)),
    );
  }
}
function capability(req: Request) {
  const auth = req.headers.authorization;
  assert(
    auth?.startsWith("Bearer cs_live_") &&
      !req.headers["payrako-person"] &&
      !req.headers["payrako-merchant"],
    "unauthorized",
  );
  return auth!.slice(7);
}
@Controller("v1/checkout")
export class PayerController {
  constructor(private readonly service: Checkouts) {}
  @Get() async view(@Req() req: Request) {
    return PayerView.parse(await this.service.payer(capability(req)));
  }
  @Post() @HttpCode(200) async submit(
    @Req() req: Request,
    @Body() body: unknown,
  ) {
    return PayerView.parse(
      await this.service.payer(capability(req), CheckoutConsent.parse(body)),
    );
  }
}
