import {
  Controller,
  Post,
  Param,
  Req,
  Res,
  type RawBodyRequest,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { Outcomes } from "../../execution/public-api";
import { ConnectorRegistry } from "../../connectors/public-api";
import type { Webhook, VerifiedOutcome } from "../../connectors/public-api";
import { assert } from "../../../shared-kernel/rules";

export abstract class ProviderVerifier {
  abstract verify(request: Webhook): Promise<VerifiedOutcome>;
}

@Controller()
export class ProviderWebhookController {
  constructor(
    private readonly registry: ConnectorRegistry,
    private readonly verifier: ProviderVerifier,
    private readonly outcomes: Outcomes,
  ) {}
  @Post("hooks/:tenant/:provider")
  async receive(
    @Res({ passthrough: true }) res: Response,
    @Req() req: RawBodyRequest<Request>,
    @Param("tenant") tenant: string,
    @Param("provider") provider: string,
  ) {
    assert(req.rawBody, "invalid_request");
    const event = await this.verifier.verify({
      tenant,
      provider,
      raw: req.rawBody,
      headers: req.headers,
    });
    const receipt = await this.outcomes.ingest(tenant, event);
    const adapter = this.registry.connector(event.provider);
    if (adapter.mode === "sandbox" && adapter.webhookAck)
      res.status(adapter.webhookAck);
    return receipt;
  }
}
