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
import { merchantBearer as bearer } from "../../../transport/http/merchant";
import {
  MerchantList,
  MerchantPage,
  MerchantPayment,
  MerchantPaymentInput,
} from "../../../transport/v1/merchant";
import { MerchantPayments } from "../public-api";

@Controller("v1/merchant/payments")
export class MerchantPaymentController {
  constructor(private readonly payments: MerchantPayments) {}
  @Get() async list(@Req() req: Request, @Query() query: unknown) {
    const key = bearer(req);
    const options = MerchantList.parse(query);
    return MerchantPage.parse(
      await this.payments.list(key, {
        ...options,
        limit: Number(options.limit ?? 20),
      }),
    );
  }
  @Get(":id") async get(@Req() req: Request, @Param("id") id: string) {
    return MerchantPayment.parse(
      await this.payments.get(bearer(req), z.uuid().parse(id)),
    );
  }
  @Post() @HttpCode(200) async create(
    @Req() req: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const key = bearer(req);
    const input = MerchantPaymentInput.parse(body);
    const phone =
      "customer" in input
        ? input.customer.phone.replace(/^\+?/, "+")
        : undefined;
    const { payment, replayed } = await this.payments.create(
      key,
      req.get("idempotency-key") ?? "",
      {
        orderId: input.reference,
        amount: input.amount,
        currency: input.currency,
        method: input.paymentMethod,
        phone,
      },
    );
    res.setHeader("Idempotency-Replayed", String(replayed));
    return MerchantPayment.parse(payment);
  }
}
