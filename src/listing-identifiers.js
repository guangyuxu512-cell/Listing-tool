// The relay uses these same identifier boundaries for a listing receipt.
export const validListingShopId=value=>/^[1-9]\d{0,31}$/.test(String(value||''));
export const validListingProductId=value=>{
  const id=String(value||'');
  return id.length<=128&&/^(?:\d{8,}|[a-z][a-z0-9_-]{1,63}:\d{8,})$/i.test(id);
};
