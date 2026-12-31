import { Controller, Get, Req, Query } from "@nestjs/common";
import type { Request } from "express";
import { user } from "../../../transport/http/request";
import {
  SeriesQuery,
  HistoryQuery,
  ActivityQuery,
} from "../../../transport/v1/queries";
import { Reports } from "../application/queries";

@Controller()
export class ReportingController {
  constructor(private readonly reports: Reports) {}
  @Get("health") async health() {
    await this.reports.healthy();
    return { status: "ok", environment: "sandbox" };
  }
  @Get("v1/analytics") analytics(@Req() req: Request, @Query() input: unknown) {
    return this.reports.summary(
      user(req, "merchant", "read"),
      SeriesQuery.parse(input),
    );
  }
  @Get("v1/operations") list(@Req() req: Request, @Query() input: unknown) {
    return this.reports.list(
      user(req, "merchant", "read"),
      HistoryQuery.parse(input),
    );
  }
  @Get("v1/activity") activity(@Req() req: Request, @Query() input: unknown) {
    return this.reports.activity(
      user(req, "merchant", "read"),
      ActivityQuery.parse(input).status,
    );
  }
  @Get("v1/metrics") metrics(@Req() req: Request) {
    return this.reports.metrics(user(req, "merchant", "read"));
  }
}
