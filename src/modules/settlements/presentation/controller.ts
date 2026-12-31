import { MerchantReconciliation } from "../application/returns";
import { merchantBearer } from "../../../transport/http/merchant";
import type { Request } from "express";
import {
  Controller,
  Body,
  Post,
  HttpCode,
  Get,
  Query,
  Req,
} from "@nestjs/common";
import { Managers } from "../../../transport/http/managers";
import { Settlements } from "../public-api";
import {
  ReconciliationPage,
  ReconciliationQuery,
  SettlementCommand,
  SettlementReply,
} from "../../../transport/v1/settlements";

@Controller()
export class SettlementController {
  constructor(
    private readonly settlements: Settlements,
    private readonly managers: Managers,
    private readonly reconciliations: MerchantReconciliation,
  ) {}
  @Get("v1/merchant/refund-reconciliations")
  async reconciliation(@Req() req: Request, @Query() raw: unknown) {
    const key = merchantBearer(req);
    const q = ReconciliationQuery.parse(raw);
    return ReconciliationPage.parse(
      await this.reconciliations.list(key, {
        ...q,
        limit: Number(q.limit ?? 20),
      }),
    );
  }
  @Post("v1/live/settlements")
  @HttpCode(200)
  async settlement(@Body() body: unknown) {
    const { tenant, person } = this.managers.current();
    const command = SettlementCommand.parse(body);
    if (command.action !== "history" && command.action !== "detail")
      await this.managers.limit(person);
    if ("password" in command)
      await this.managers.confirm(command.password, command.factor);
    const run = () => {
      switch (command.action) {
        case "history":
          return this.settlements.snapshot(tenant, command);
        case "detail":
          return this.settlements.detail(tenant, command.id, command.entry);
        case "preview":
          return this.settlements.statement(tenant, command.file);
        case "import":
          return this.settlements.statement(
            tenant,
            command.file,
            command.digest,
          );
        default:
          return this.settlements.change(tenant, command);
      }
    };
    return SettlementReply.parse(await run());
  }
}
