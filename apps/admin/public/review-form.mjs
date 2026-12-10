// Client feedback only. The server independently authorizes and validates every review.
export function reviewRequirements(decision, application, form) {
  const missing=[];
  if(application.status!=='underReview')missing.push('Only an application awaiting review can be decided.');
  // 10 Dec 2026 (Aman): the note is optional and approving is the confirmation.
  if(form.note.trim().length>1000)missing.push('Keep the message under 1000 characters.');
  if(decision==='requestChanges'){
    if(!form.issues.length)missing.push('Tick what needs fixing.');
    return missing;
  }
  if(!['aadhaar','selfie'].every(kind=>application.photos.some(p=>p.kind===kind&&p.available)))missing.push('The Aadhaar photo and selfie are not both uploaded.');
  if(application.paymentMode!==application.paymentModeConfigured)missing.push('The application payment mode does not match the current booking mode.');
  if(application.training.required&&(!application.training.completed||!application.training.quizPassed))missing.push('The required training and quiz must be completed.');
  const active=new Set(application.societies.filter(s=>application.requestedSocietyIds.includes(s.id)).map(s=>s.id));
  if(application.coveragePolicy!=='captainAreaV1'&&(!form.societyIds.length||form.societyIds.length>10||form.societyIds.some(id=>!active.has(id))))missing.push('Tick at least one society (up to 10).');
  return missing;
}
