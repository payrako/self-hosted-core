import { Controller, Get, Post, Req, Body } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { user } from "../../../transport/http/request";
import { readRule } from "../../../transport/v1/commands";
import { Command } from "../../../transport/v1/schemas";
import { assert } from "../../../shared-kernel/rules";
import { validate } from "../../payments/public-api";
import { Routing } from "../application/rules";
const Publish = z.strictObject({
  expected: z.int().positive(),
  policy: z.unknown(),
});
const Preview = z.strictObject({
  key: z.string(),
  policy: z.unknown(),
  request: Command,
});
@Controller()
export class RoutingController {
  constructor(private readonly routing: Routing) {}
  @Get("v1/rules") read(@Req() req: Request) {
    return this.routing.read(user(req, "merchant", "read"));
  }
  @Post("v1/rules") save(@Req() req: Request, @Body() body: unknown) {
    const tenant = user(req, "merchant", "configure", "routing");
    const { expected, policy } = Publish.parse(body);
    return this.routing.publish(tenant, expected, readRule(policy));
  }
  @Post("v1/simulate") preview(@Req() req: Request, @Body() body: unknown) {
    const tenant = user(req, "merchant", "read");
    const { request, policy, key } = Preview.parse(body);
    validate(request, request.scenario === "action");
    assert(!("parent" in request), "requires_original_provider");
    return this.routing.preview(tenant, readRule(policy), request, key);
  }
}
