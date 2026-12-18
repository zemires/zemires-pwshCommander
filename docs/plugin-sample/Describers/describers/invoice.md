---
# A Markdown describer: the front matter says which files it is for, the rest is what the model is asked.
name: invoice
extension: [pdf, xml]
path: ['*\Invoices\*', '*\Rechnungen\*']
priority: 10
---
This is an invoice. From its content, give:

- the vendor and the customer,
- the invoice number and date, and when it is due,
- the total with currency and VAT,
- what was bought, in one line.

Then say in one sentence whether anything looks wrong (a missing VAT number, a total that does not add up).
