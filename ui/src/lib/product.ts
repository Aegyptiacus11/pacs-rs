/** The product's name, fixed when the interface is built (`VITE_PRODUCT_NAME`, which the image's
 * build sets from `PACS_PRODUCT_NAME`): the prefix of what the interface keeps in the browser
 * and of its viewer's ids. Nothing on screen shows it. */
export const PRODUCT: string = import.meta.env.VITE_PRODUCT_NAME || "pacs-rs";
