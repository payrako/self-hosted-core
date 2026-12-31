import { Controller, Post, Req, Param, Body } from "@nestjs/common";
import type { Request } from "express";
import { user, uuid } from "../../../transport/http/request";
import { CaseAction } from "../../../transport/v1/schemas";
import { Cases } from "../application/cases";

@Controller()
export class CasesController {
  constructor(private readonly cases: Cases) {}
  @Post("v1/operations/:id/cases") handle(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    return this.cases.handle(
      user(req, "merchant", "operate", "disputes"),
      uuid(id),
      CaseAction.parse(body).action,
    );
  }
}
