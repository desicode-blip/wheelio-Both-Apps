import 'package:flutter/material.dart';
import 'package:washkrew_ui/washkrew_ui.dart';

import 'package:washkrew_firebase/washkrew_firebase.dart' show backendError;

import '../data/store.dart';
import '../screens/parts.dart' show WTitle;

// OP-PAYROLL (7 Dec 2026, Aman). A Captain the admin marks as "payroll" is on the WashKrew
// salary. The same Captain app changes by itself when admin flips the switch:
//   - no job offer alerts (jobs come from the admin's day planner),
//   - no rupees per wash in the Money tab (salary is paid by the team),
//   - "Can't do this job" on Go to vehicle hands the job back for reassignment,
//   - after the before photos, and again after the after photos, a green card asks the
//     Captain to send the customer the FIRST photo on WhatsApp (one tap opens the chat
//     with the message ready; the Captain taps Send).
// A regular (marketplace) Captain sees none of this. Server side: payroll.mjs.

extension PayrollCaptain on CaptainStore {
  /// True for a Captain the admin marked as payroll (captains/{uid}.employment).
  bool get payrollCaptain => isLive && liveCaptain['employment'] == 'payroll';

  /// The server's per-Captain switches (captainFeatures in payroll.mjs). Missing = marketplace.
  bool feature(String name, {required bool marketplace}) {
    final f = liveCaptain['features'];
    return f is Map && f[name] is bool ? f[name] as bool : marketplace;
  }

  /// Today's payroll jobs whose before or after photo still has to go to the customer.
  /// Worked out from the jobs themselves, so it survives closing and reopening the app.
  List<WhatsAppPhotoPrompt> get whatsAppPrompts {
    if (!payrollCaptain || !feature('customerWhatsAppPhotos', marketplace: false)) return const [];
    final out = <WhatsAppPhotoPrompt>[];
    for (final o in liveOrders.values) {
      if (o['operatingModel'] != 'payroll' || o['captainId'] != liveUid || (o['customerWhatsApp'] as String? ?? '').isEmpty) continue;
      final sent = o['whatsappPhotos'] is Map ? o['whatsappPhotos'] as Map : const {};
      final status = o['status'] as String? ?? '';
      final evidence = o['evidence'] is Map ? o['evidence'] as Map : const {};
      final owner = o['customerFirstName'] as String? ?? '';
      final id = o['id'] as String;
      if (sent['before'] == null && evidence['before_0'] != null && ['washing', 'photosReady', 'approved'].contains(status) && !whatsAppDismissed.contains('$id/before')) {
        out.add(WhatsAppPhotoPrompt(id, 'before', owner, o['plate'] as String? ?? ''));
      }
      if (sent['after'] == null && evidence['after_0'] != null && ['photosReady', 'approved'].contains(status) && !whatsAppDismissed.contains('$id/after')) {
        out.add(WhatsAppPhotoPrompt(id, 'after', owner, o['plate'] as String? ?? ''));
      }
    }
    return out;
  }

  /// Opens WhatsApp with the customer's chat and the photo message ready. Returns the problem
  /// to show on the card, or null when WhatsApp opened.
  Future<String?> sendWhatsAppPhoto(WhatsAppPhotoPrompt p) async {
    try {
      final r = await live!.call('payrollPhotoLink', {'orderId': p.orderId, 'stage': p.stage});
      final opened = await Device.openWhatsApp(r['phone'] as String, r['text'] as String);
      if (!opened) return t('WhatsApp did not open. Is it installed?', 'WhatsApp नहीं खुला। क्या यह इंस्टॉल है?', 'WhatsApp తెరుచుకోలేదు. ఇన్‌స్టాల్ అయిందా?');
      set(() => whatsAppDismissed.add('${p.orderId}/${p.stage}'));
      return null;
    } catch (e) {
      return backendError(e);
    }
  }

  /// "Can't do this job": the server gives it to another payroll Captain today, or moves it
  /// to tomorrow, and tells the admin.
  Future<bool> cantDoPayrollJob(String orderId, String reason) async {
    try {
      final r = await live!.call('payrollCantDo', {'orderId': orderId, 'reason': reason});
      set(() => toast = r['outcome'] == 'nextDay'
          ? t('Okay. The job moved to tomorrow and the team knows.', 'ठीक है। काम कल पर गया और टीम को पता है।', 'సరే. పని రేపటికి మారింది, టీమ్‌కి తెలుసు.')
          : t('Okay. Another Captain will do this job.', 'ठीक है। यह काम दूसरा कैप्टन करेगा।', 'సరే. ఈ పని ఇంకో కెప్టెన్ చేస్తారు.'));
      return true;
    } catch (e) {
      set(() => toast = backendError(e));
      return false;
    }
  }
}

class WhatsAppPhotoPrompt {
  const WhatsAppPhotoPrompt(this.orderId, this.stage, this.owner, this.plate);
  final String orderId, stage, owner, plate;
}

const _whatsAppGreen = Color(0xFF16A34A);

/// The green card "Send the before photo to Ravi". 15 Dec 2026 (Aman): it floated over every
/// screen (the jobs list and the button that moves the job on). Now it sits inside that job's
/// own step screen: the before photo on the washing screen, the after photo on the sending and
/// done screens.
class WhatsAppPhotoCard extends StatefulWidget {
  const WhatsAppPhotoCard({super.key, required this.orderId, required this.stage});
  final String orderId, stage;
  @override
  State<WhatsAppPhotoCard> createState() => _WhatsAppPhotoCardState();
}

class _WhatsAppPhotoCardState extends State<WhatsAppPhotoCard> {
  bool sending = false;
  String? error;
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    if (!store.isLive || !store.payrollCaptain) return const SizedBox.shrink();
    final p = store.whatsAppPrompts.where((x) => x.orderId == widget.orderId && x.stage == widget.stage).firstOrNull;
    if (p == null) return const SizedBox.shrink();
    final before = p.stage == 'before';
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Material(
        type: MaterialType.transparency,
        child: Container(
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
          decoration: BoxDecoration(color: WColor.white, borderRadius: BorderRadius.circular(18), border: Border.all(color: _whatsAppGreen, width: 2)),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
            Row(children: [
              const WIconView(WIcon.chat, size: 20, color: _whatsAppGreen),
              const SizedBox(width: 8),
              Expanded(child: WText(
                before
                    ? store.t('Send the before photo to ${p.owner}', '${p.owner} को पहले वाली फ़ोटो भेजें', '${p.owner}కి ముందు ఫోటో పంపండి')
                    : store.t('Send the after photo to ${p.owner}', '${p.owner} को बाद वाली फ़ोटो भेजें', '${p.owner}కి తర్వాత ఫోటో పంపండి'),
                WType.body, weight: FontWeight.w700)),
            ]),
            const SizedBox(height: 4),
            WText(store.t('WhatsApp opens with the message ready. Tap Send there.', 'WhatsApp मैसेज के साथ खुलेगा। वहाँ Send दबाएँ।', 'WhatsApp మెసేజ్‌తో తెరుచుకుంటుంది. అక్కడ Send నొక్కండి.'), WType.small, color: WColor.muted),
            const SizedBox(height: 10),
            WButton(store.t('Open WhatsApp', 'WhatsApp खोलें', 'WhatsApp తెరవండి'), icon: WIcon.chat, kind: ButtonKind.success, loading: sending, onTap: sending ? null : () async {
              setState(() { sending = true; error = null; });
              final problem = await store.sendWhatsAppPhoto(p);
              if (mounted) setState(() { sending = false; error = problem; });
            }),
            // Shown right here, so a failed tap never looks like nothing happened.
            if (error != null) Padding(padding: const EdgeInsets.only(top: 8), child: WText(error!, WType.small, color: WColor.destructive)),
          ]),
        ),
      ),
    );
  }
}

/// Money tab for a payroll Captain: work done, no rupees per wash.
class PayrollWorkTab extends StatelessWidget {
  const PayrollWorkTab({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    final today = DateTime.now().toIso8601String().substring(0, 10), month = today.substring(0, 7);
    final mine = store.liveOrders.values.where((o) => (o['operatingModel'] == 'payroll' || o['captainEmployment'] == 'payroll') && o['captainId'] == store.liveUid);
    bool done(Map<String, dynamic> o) => ['photosReady', 'approved'].contains(o['status']);
    final doneToday = mine.where((o) => o['day'] == today && done(o)).length, plannedToday = mine.where((o) => o['day'] == today && o['status'] != 'missed').length;
    final doneMonth = mine.where((o) => (o['day'] as String? ?? '').startsWith(month) && done(o)).length;
    Widget tile(String label, String value) => Expanded(child: WCard(child: Padding(
      padding: const EdgeInsets.all(16),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [WText(value, WType.title), const SizedBox(height: 4), WText(label, WType.small, color: WColor.muted)]),
    )));
    return SafeArea(child: ListView(padding: const EdgeInsets.symmetric(horizontal: WSpace.gutterCaptain), children: [
      WTitle(store.t('My work', 'मेरा काम', 'నా పని'), top: 22, bottom: 14),
      Row(children: [
        tile(store.t('Done today', 'आज पूरे', 'ఈరోజు పూర్తి'), '$doneToday / $plannedToday'),
        const SizedBox(width: 12),
        tile(store.t('Done this month', 'इस महीने पूरे', 'ఈ నెల పూర్తి'), '$doneMonth'),
      ]),
      const SizedBox(height: 16),
      WText(store.t('You are on the WashKrew payroll. Your salary is paid by the team, not per wash.', 'आप WashKrew पेरोल पर हैं। आपकी सैलरी टीम देती है, हर वॉश पर नहीं।', 'మీరు WashKrew పేరోల్‌లో ఉన్నారు. మీ జీతం టీమ్ ఇస్తుంది, ఒక్కో వాష్‌కి కాదు.'), WType.body, color: WColor.muted),
    ]));
  }
}

/// "Can't do this job" on Go to vehicle, for payroll Captains before they arrive.
class CantDoJobLink extends StatelessWidget {
  const CantDoJobLink({super.key, required this.orderId});
  final String orderId;
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    return WLink(store.t('Can’t do this job', 'यह काम नहीं कर पाऊँगा', 'ఈ పని చేయలేను'), onTap: () async {
      final reasons = [
        store.t('Not feeling well', 'तबीयत ठीक नहीं', 'ఆరోగ్యం బాలేదు'),
        store.t('Vehicle not there', 'गाड़ी वहाँ नहीं है', 'వాహనం అక్కడ లేదు'),
        store.t('Too many jobs today', 'आज बहुत काम है', 'ఈరోజు చాలా పనులు'),
        store.t('Other reason', 'कोई और कारण', 'ఇంకో కారణం'),
      ];
      final reason = await showWSheet<String>(context, height: 420, gutter: WSpace.gutterCaptain, builder: (sheet) => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          WText(store.t('Why can’t you do it?', 'क्यों नहीं कर पाएँगे?', 'ఎందుకు చేయలేరు?'), WType.title),
          const SizedBox(height: 6),
          WText(store.t('The job goes to another Captain, or to tomorrow. The team is told.', 'काम दूसरे कैप्टन को या कल पर जाएगा। टीम को बताया जाएगा।', 'పని ఇంకో కెప్టెన్‌కి లేదా రేపటికి వెళ్తుంది. టీమ్‌కి తెలుస్తుంది.'), WType.small, color: WColor.muted),
          const SizedBox(height: 12),
          for (final r in reasons) Padding(padding: const EdgeInsets.only(bottom: 8), child: WButton(r, kind: ButtonKind.outline, onTap: () => Navigator.of(sheet).pop(r))),
        ],
      ));
      if (reason == null || !context.mounted) return;
      if (await store.cantDoPayrollJob(orderId, reason) && context.mounted) context.router.home();
    });
  }
}
