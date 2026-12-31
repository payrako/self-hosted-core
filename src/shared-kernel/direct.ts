export type DirectPayment = Readonly<{
  paymentMethod: string;
  payerPhone: string;
}>;
export type NextAction = Readonly<
  {
    paymentMethod: string;
  } & ({ type: "redirect"; url: string } | { type: "ussd" })
>;
