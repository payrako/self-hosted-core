import {
  Controller,
  HttpCode,
  Param,
  Post,
  Req,
  type RawBodyRequest,
} from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { assert } from "../../../shared-kernel/rules";
import { Receipts, providers } from "../public-api";

@Controller()
export class ReceiptController {
  constructor(private readonly receipts: Receipts) {}
  @Post("hooks/alerts/:provider/:channel")
  @HttpCode(200)
  handle(
    @Req() req: RawBodyRequest<Request>,
    @Param("provider") provider: string,
    @Param("channel") channel: string,
  ) {
    assert(
      req.rawBody &&
        !req.get("content-encoding") &&
        !req.originalUrl.includes("?"),
      "invalid_request",
    );
    return this.receipts.accept({
      provider: z.enum(providers).parse(provider),
      channel: z.uuid().parse(channel),
      raw: req.rawBody,
      headers: req.headers,
      contentType:
        req.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "",
    });
  }
}
