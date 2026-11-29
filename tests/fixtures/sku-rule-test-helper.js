// An explicit, self-contained rule for tests unrelated to SKU validation.
// The production implementation still requires the platform's actual rules.
export const openSkuRule=(...names)=>({productSpecRule:{supportPropertyDiy:true,
  requiredSpecDetails:names.map(sellPropertyName=>({sellPropertyName,required:false,
    supportDiy:true,propertyValues:[]}))}});
