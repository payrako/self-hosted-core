import { Body, Controller, Get, HttpCode, Post } from "@nestjs/common";
import { Managers } from "../../../transport/http/managers";
import {
  ProductionOverview,
  OperationFilter,
  ProductionOperations,
} from "../../../transport/v1/production";
import { ProductionReporting } from "../application/production";
@Controller("v1/live")
export class ProductionController {
  constructor(
    private readonly reports: ProductionReporting,
    private readonly managers: Managers,
  ) {}
  @Post("operations")
  @HttpCode(200)
  async operations(@Body() body: unknown) {
    const page = await this.reports.operations(
      this.managers.current().tenant,
      OperationFilter.parse(body),
    );
    return ProductionOperations.parse({
      next: page.next,
      items: page.items.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
    });
  }
  @Get("overview") async overview() {
    return ProductionOverview.parse(
      await this.reports.overview(this.managers.current().tenant),
    );
  }
}
