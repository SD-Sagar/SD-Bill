# SD-Bill

SD-Bill is a browser-based invoice and receipt tool for SD-Dev Consultancy. It creates A4 invoices, saves them locally, and exports them as PDFs.

## Run locally

No build or package installation is required. From this folder, run:

```powershell
python -m http.server 8000
```

Then open <http://localhost:8000>. A modern browser and an internet connection are recommended for the hosted fonts and PDF library. If the PDF library is unavailable, the export button uses the browser's print dialog.

## Features

- Create invoices with client, organization, contact, tax, project, and line-item details.
- Set INR or USD currency, payment status, discount, and tax; choose whether GST is included.
- In partial-payment mode, mark individual services as paid and see paid and remaining totals in the exported PDF.
- Tax appears on the invoice only when enabled and a nonzero tax amount is calculated.
- Save, retrieve, filter, and verify saved invoices using a SHA-256 integrity hash.
- Save an invoice automatically when exporting it as a PDF.
- On mobile, export the PDF to view the invoice; saved receipts can be loaded later for editing.

## Data and privacy

Invoice records are stored in IndexedDB in the current browser profile; there is no application server or cloud sync. Clearing the browser's site data may delete saved invoices. Exported PDFs are saved through the browser.
