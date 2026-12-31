import { Controller, Body, Get, Post, Req, Param } from "@nestjs/common";
import type { Request } from "express";
import { canOperate, uuid, user, key } from "../../../transport/http/request";
import { operationScope } from "../../credentials/public-api";
import { machineContext } from "../../../platform/actor";
import { submission } from "../../../transport/v1/commands";
import { link, decode } from "../../identity/public-api";
import { ConnectorRegistry } from "../../connectors/public-api";
import { Payments } from "../application/payments";

@Controller()
export class PaymentsController {
  constructor(
    private readonly payments: Payments,
    private readonly registry: ConnectorRegistry,
  ) {}
  @Post("v1/operations") create(@Req() req: Request, @Body() body: unknown) {
    const tenant = user(req, "merchant", "read");
    const idempotency = key(req);
    const command = submission(body, idempotency);
    user(req, "merchant", "operate", operationScope[command.request.kind]);
    return this.payments.create(tenant, idempotency, command);
  }
  @Get("v1/operations/:id") async detail(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    const tenant = user(req, "merchant", "read");
    const detail = await this.payments.detail(tenant, uuid(id));
    const machine = machineContext.getStore();
    if (!machine && !canOperate())
      return { ...detail, actions: [], nextAction: undefined };
    const confirmed = detail.attempts.find((a) => a.status === "confirmed");
    return {
      ...detail,
      nextAction:
        canOperate() && detail.state === "processing"
          ? detail.nextAction
          : undefined,
      actions: confirmed
        ? detail.actions.filter(
            (action) =>
              (!machine ||
                machine.scopes.includes(operationScope[action.kind])) &&
              this.registry.supports(confirmed.provider, {
                kind: action.kind,
                currency: detail.currency,
              }),
          )
        : detail.actions,
      link:
        canOperate() && detail.state === "requires_action"
          ? link(tenant, id)
          : undefined,
    };
  }
  @Post("v1/operations/:id/approve") approve(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return this.payments.approve(user(req, "approver"), uuid(id));
  }
  @Get("checkout/:token") checkout(@Param("token") token: string) {
    const { tenant, id } = decode(token);
    return this.payments.checkout(tenant, id, false);
  }
  @Post("checkout/:token") confirm(@Param("token") token: string) {
    const { tenant, id } = decode(token);
    return this.payments.checkout(tenant, id, true);
  }
}
