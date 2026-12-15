// 15 Dec 2026 (Aman): vehicle categories added in admin live in config/operations.extraVehicleTypes,
// each with a baseKind (hatchback, sedan, suv or bike) for its icon, care steps and monthly class.
// They are kept apart from vehicleTypes because Customer app builds before 1.0.7 accept only the
// four original kinds there; those builds simply do not show the new categories.
export const allVehicleTypes=cfg=>[...(cfg?.vehicleTypes??[]),...(cfg?.extraVehicleTypes??[])];
export const findVehicleType=(cfg,kind)=>allVehicleTypes(cfg).find(v=>v.kind===kind);
