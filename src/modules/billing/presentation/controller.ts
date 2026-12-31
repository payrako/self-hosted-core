import {
  Controller,
  Get,
  Post,
  Body,
  HttpCode,
  Param,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { Managers } from "../../../transport/http/managers";
import { merchantBearer } from "../../../transport/http/merchant";
import {
  Basket,
  Breakdown,
  CreditNote,
  BillingAdmin,
  BillingCommand,
  BillingPanel,
  BillingResult,
  Catalog,
  CatalogQuery,
  InvoiceQuery,
  InvoicePage,
  InvoiceDetail,
  InvoicePdf,
} from "../../../transport/v1/billing";
import { Billing } from "../application/service";

@Controller("v1/merchant/billing")
export class BillingController {
  constructor(private readonly service: Billing) {}
  @Get() async list(@Req() req: Request, @Query() query: unknown) {
    const scope = await this.service.grant(merchantBearer(req)),
      q = CatalogQuery.parse(query);
    return Catalog.parse(
      await this.service.catalog(scope, q.after, q.reference),
    );
  }
  @Post() @HttpCode(200) async write(
    @Req() req: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.service.write(
      await this.service.grant(merchantBearer(req)),
      BillingCommand.parse(body),
      req.get("idempotency-key") ?? "",
    );
    res.setHeader("Idempotency-Replayed", String(r.replayed));
    return BillingResult.parse(r.value);
  }
  @Post("preview") @HttpCode(200) async preview(
    @Req() req: Request,
    @Body() body: unknown,
  ) {
    return Breakdown.parse(
      await this.service.preview(
        await this.service.grant(merchantBearer(req)),
        Basket.parse(body),
      ),
    );
  }
  @Get("invoices/:id/credit-notes/:noteId") async note(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("noteId") note: string,
  ) {
    return CreditNote.parse(
      await this.service.note(
        await this.service.grant(merchantBearer(req)),
        z.uuid().parse(id),
        z.uuid().parse(note),
      ),
    );
  }
  @Get("invoices/:id/credit-notes/:noteId/pdf") async notePdf(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("noteId") note: string,
  ) {
    return InvoicePdf.parse(
      await this.service.pdf(
        await this.service.grant(merchantBearer(req)),
        z.uuid().parse(id),
        undefined,
        z.uuid().parse(note),
      ),
    );
  }
  @Get("invoices") async invoices(
    @Req() req: Request,
    @Query() query: unknown,
  ) {
    const scope = await this.service.grant(merchantBearer(req)),
      q = InvoiceQuery.parse(query);
    return InvoicePage.parse(
      await this.service.list(scope, { ...q, limit: Number(q.limit ?? 20) }),
    );
  }
  @Get("invoices/:id") async detail(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return InvoiceDetail.parse(
      await this.service.detail(
        await this.service.grant(merchantBearer(req)),
        z.uuid().parse(id),
      ),
    );
  }
  @Get("invoices/:id/pdf") async pdf(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return InvoicePdf.parse(
      await this.service.pdf(
        await this.service.grant(merchantBearer(req)),
        z.uuid().parse(id),
      ),
    );
  }
}
@Controller("v1/checkout/subscription/invoices")
export class InvoiceController {
  constructor(private readonly service: Billing) {}
  @Get(":id/credit-notes/:noteId") async credit(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("noteId") note: string,
  ) {
    return InvoicePdf.parse(
      await this.service.payer(
        req.get("authorization")?.slice(7) ?? "",
        z.uuid().parse(id),
        z.uuid().parse(note),
      ),
    );
  }
  @Get(":id") async invoice(@Req() req: Request, @Param("id") id: string) {
    return InvoicePdf.parse(
      await this.service.payer(
        req.get("authorization")?.slice(7) ?? "",
        z.uuid().parse(id),
      ),
    );
  }
}
@Controller("v1/live/billing")
export class BillingAdminController {
  constructor(
    private readonly service: Billing,
    private readonly managers: Managers,
  ) {}
  @Get() async panel() {
    return BillingPanel.parse(await this.service.panel());
  }
  @Post() @HttpCode(200) async change(@Body() body: unknown) {
    const { person } = this.managers.current();
    await this.managers.limit(person);
    const c = BillingAdmin.parse(body),
      admin = { kind: "admin" } as const;
    switch (c.action) {
      case "preview":
        return Breakdown.parse(await this.service.preview(admin, c.basket));
      case "creditPdf":
        return InvoicePdf.parse(
          await this.service.pdf(admin, c.id, undefined, c.noteId),
        );
      case "catalog":
        return Catalog.parse(
          await this.service.catalog(admin, c.after, c.reference),
        );
      case "search":
        return InvoicePage.parse(
          await this.service.list(admin, {
            ...c,
            limit: Number(c.limit ?? 20),
          }),
        );
      case "detail":
        return InvoiceDetail.parse(await this.service.detail(admin, c.id));
      case "pdf":
        return InvoicePdf.parse(await this.service.pdf(admin, c.id));
      case "write":
        await this.managers.confirm(c.password, c.factor);
        return BillingResult.parse(
          (await this.service.write(admin, c.command, c.key)).value,
        );
      case "settings":
        await this.managers.confirm(c.password, c.factor);
        await this.service.configure(c);
        return { ok: true };
    }
  }
}
