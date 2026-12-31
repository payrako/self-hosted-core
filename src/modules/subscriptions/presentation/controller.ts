import { Controller, Post, Patch, Req, Param, Body } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { user, key, uuid } from "../../../transport/http/request";
import { Schedule } from "../../../transport/v1/schemas";
import { Subscriptions } from "../application/schedules";
const Change = z.strictObject({
  status: z.enum(["paused", "active", "revoked"]),
});
@Controller()
export class SubscriptionsController {
  constructor(private readonly subscriptions: Subscriptions) {}
  @Post("v1/schedules") create(@Req() req: Request, @Body() body: unknown) {
    const tenant = user(req, "merchant", "operate", "subscriptions"),
      requestKey = key(req);
    return this.subscriptions.create(tenant, requestKey, Schedule.parse(body));
  }
  @Patch("v1/schedules/:id") update(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const tenant = user(req, "merchant", "operate", "subscriptions");
    const { status } = Change.parse(body);
    return this.subscriptions.update(tenant, uuid(id), status);
  }
}
