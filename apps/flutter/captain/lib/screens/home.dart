import 'package:washkrew_captain_jobs/washkrew_captain_jobs.dart';
import '../features/monthly_jobs.dart';
import '../features/recurring_assignments.dart';
import '../features/payroll_mode.dart';
import 'package:washkrew_service_recovery/washkrew_service_recovery.dart' show RecoveryCaseCard;
import '../features/preview_features.dart' show speakTerms;
import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:washkrew_ui/washkrew_ui.dart';
import 'package:washkrew_firebase/washkrew_firebase.dart' show DesignPhoto;

import '../data/store.dart';
import 'money.dart';
import 'onboarding.dart';
import 'parts.dart';
import 'welcome.dart';

// MARK: Tabs (Home · Jobs · Money · Me)

class CaptainTabs extends StatefulWidget {
  const CaptainTabs({super.key});
  @override
  State<CaptainTabs> createState() => _CaptainTabsState();
}

class _CaptainTabsState extends State<CaptainTabs> {
  Timer? _nudge;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // After a guest has looked around for a while, offer the light sign-up once.
    final store = context.store;
    if (_nudge != null || !store.exploring || store.registered || store.nudgeShown) return;
    _nudge = Timer(const Duration(seconds: 45), () {
      if (!mounted || store.registered || store.nudgeShown || context.router.path.isNotEmpty) return;
      store.set(() => store.nudgeShown = true);
      showWSheet<void>(context, height: 400, gutter: WSpace.gutterCaptain, builder: (_) => const SignUpNudge());
    });
  }

  @override
  void dispose() {
    _nudge?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    return Material(
      color: WColor.canvas,
      child: Column(
        children: [
          Expanded(
            child: switch (router.tab) {
              1 => const JobsTab(),
              // OP-PAYROLL: salaried Captains see work done, not rupees per wash.
              2 => store.payrollCaptain ? const PayrollWorkTab() : const MoneyTab(),
              3 => const MeTab(),
              _ => const CaptainHome(),
            },
          ),
          WBottomNav(
            selection: router.tab,
            onSelect: (t) => router.tab = t,
            items: [
              NavItem(0, store.t('Home', 'होम', 'హోమ్'), WIcon.home),
              NavItem(1, store.t('Jobs', 'काम', 'పనులు'), WIcon.list),
              NavItem(2, store.t('Money', 'पैसे', 'డబ్బు'), WIcon.rupee),
              NavItem(3, store.t('Me', 'मैं', 'నేను'), WIcon.user),
            ],
          ),
        ],
      ),
    );
  }
}

// MARK: W20 offline · W21 online · W24 daily limit · W50 low signal

class CaptainHome extends StatefulWidget {
  const CaptainHome({super.key});
  @override
  State<CaptainHome> createState() => _CaptainHomeState();
}

class _CaptainHomeState extends State<CaptainHome> {
  Timer? _ring;

  // v2 SH-NOTIFY: ask once after install, on top of Home.
  String? _notifyCheckedFor;
  void _askNotificationsOnce() {
    final store = context.store, router = context.router;
    if (!store.alertsProfileReady || _notifyCheckedFor == store.liveUid || router.path.isNotEmpty) return;
    final account = store.liveUid;
    _notifyCheckedFor = account;
    store.loadPreviewFeatures();
    store.shouldAskNotificationsFirst().then((ask) {
      if (ask && mounted && store.liveUid == account && router.path.isEmpty) router.go(N.notifyFirst);
    });
  }

  String? _ringKey;
  final Set<String> _rung = {};

  /// Demo: a job rings a few seconds after going online (and again each time Home is back on top).
  void _scheduleRing(bool want) {
    // Live: the alert opens when the server sends this captain a job offer.
    if (context.store.isLive) {
      final store = context.store, router = context.router;
      String ringKey(Job j)=>'${j.id}:${store.offerExpiry[j.id]?.millisecondsSinceEpoch}';
      final fresh = store.liveOffers.where((j) => !_rung.contains(ringKey(j))).toList();
      if (!want || fresh.isEmpty) return;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !Device.appIsActive || router.path.isNotEmpty || router.tab != 0) return;
        store.showLiveOffer(router);
        if (router.isAt(N.jobAlert) || router.isAt(N.monthlyAlert)) {
          _rung.addAll(fresh.map(ringKey));
        }
      });
      return;
    }
    final key = want ? 'on' : null;
    if (key == _ringKey) return;
    _ringKey = key;
    _ring?.cancel();
    if (!want) return;
    _ring = Timer(const Duration(seconds: 4), () {
      final store = context.store, router = context.router;
      _ringKey = null;
      if (!mounted || !store.online || router.path.isNotEmpty || router.tab != 0) return;
      store.notify(WNotifKind.newJob, job: offerPool[0], deliver: false);
      router.push(R(N.jobAlert, flag: store.batchedAlert));
    });
  }

  @override
  void dispose() {
    _ring?.cancel();
    super.dispose();
  }

  /// Guests sign up (name, number, code) before going online.
  void _setOnline(bool on) {
    final store = context.store;
    // Profile sent and not approved yet: explain, with the call option after 30 minutes.
    // 3 Dec (Aman): the first-time setup carries on into KYC (not the plain area editor).
    if(on&&store.captainAreaEnabled&&store.registered&&!store.hasServiceArea){context.router.go(N.workSetup);return;}
    // 3 Dec (Aman): under review, Go online lights up the "waiting for approval" card again.
    if (on && store.underReview) {
      store.awaitingApproval = true;
      store.highlightReview();
      return;
    }
    if (on && !store.registered) {
      store.set(() => store.onlineAfterSignUp = true);
      context.router.push(const R(N.signUp));
    } else if (store.isLive) {
      // Only approved captains can go online on the server; others finish KYC first.
      if (on && !store.signedUp) {
        context.router.push(const R(N.steps));
        return;
      }
      store.set(() => store.online = on);
      store.liveSetOnline(on).catchError((Object _) => store.set(() => store.online = !on));
    } else {
      store.set(() => store.online = on);
    }
  }

  Widget _alertBox(WIcon icon, Tone tone, String title, String text) => Container(
    padding: const EdgeInsets.all(16),
    decoration: BoxDecoration(color: tone.background, borderRadius: BorderRadius.circular(14)),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        WIconView(icon, size: 17, color: tone.bannerText),
        const SizedBox(width: 12),
        Expanded(child: WRich([('$title ', bold), (text, null)], WType.caption, color: tone.bannerText, size: 14.5)),
      ],
    ),
  );

  Widget _miniStat(WIcon icon, String big, String small) => Expanded(
    child: Row(
      mainAxisAlignment: MainAxisAlignment.center,
      children: [
        WIconView(icon, size: 15, color: WColor.primaryStrong),
        const SizedBox(width: 8),
        Column(crossAxisAlignment: CrossAxisAlignment.start, children: [WText(big, WType.title, size: 17, mono: true, maxLines: 1), WText(small, WType.small)]),
      ],
    ),
  );

  Widget _stat(WIcon icon, Tone tone, String big, String small) => Expanded(
    child: Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(color: tone.background, borderRadius: BorderRadius.circular(14)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          WIconView(icon, size: 21, color: tone == Tone.ok ? WColor.heading : WColor.primaryStrong),
          const SizedBox(height: 6),
          WText(big, WType.section, weight: semibold),
          const SizedBox(height: 6),
          WText(small, WType.caption, color: WColor.heading),
        ],
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted) _askNotificationsOnce(); });
    final store = context.store, router = context.router;
    final limitReached = store.jobLimit>0 && store.jobsToday >= store.jobLimit;
    final hasPlan = store.signedUp && store.todayJobs.isNotEmpty;
    // Jobs wait until the first-time work-profile animation has landed.
    _scheduleRing(store.online && !store.workSetupLanding && !store.chipGlow && isTopScreen(context) && router.tab == 0 && !limitReached);
    // 14 Nov (Aman): first open after approval: the success message.
    if (store.approvalNoticePending && !store.reviewNoticePending && !store.workSetupLanding && !store.chipGlow && isTopScreen(context) && router.tab == 0) {
      store.markApprovalSeen();
      WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted) showApprovedNotice(context); });
    }
    // After the first-time work profile while not approved yet (once the chip has glowed).
    if (store.reviewNoticePending && !store.workSetupLanding && !store.chipGlow && isTopScreen(context) && router.tab == 0) {
      store.reviewNoticePending = false;
      final submitted = store.justSubmitted;
      store.justSubmitted = false;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && context.store.underReview) showReviewNotice(context, submitted: submitted);
      });
    }
    // 3 Dec (Aman): sign-up started from Go online carries on into onboarding by itself.
    if (store.resumeOnboarding && store.liveLoaded && isTopScreen(context) && router.tab == 0) {
      store.resumeOnboarding = false;
      if (!store.signedUp && !store.underReview) {
        WidgetsBinding.instance.addPostFrameCallback((_) { if (mounted) continueOnboarding(context.store, context.router); });
      }
    }
    final pad = MediaQuery.paddingOf(context);
    return ColoredBox(
      color: WColor.canvas,
      child: Column(
        children: [
          // Header stays put while the page scrolls.
          Container(
            padding: EdgeInsets.fromLTRB(WSpace.gutterCaptain, pad.top + 10, WSpace.gutterCaptain, 10),
            decoration: const BoxDecoration(
              color: WColor.canvas,
              border: Border(bottom: BorderSide(color: WColor.divider)),
            ),
            child: Row(
              children: [
                if (store.registered) ...[
                  const WProfilePhoto(size: 40, badge: false),
                  const SizedBox(width: 10),
                  Flexible(child: WText(store.firstName, WType.title, size: 18, maxLines: 1)),
                ] else
                  // Guest: tap to sign up (name, number, code), then back to Home.
                  Pressable(
                    label: store.t('Guest. Tap to sign up', 'मेहमान। साइन अप के लिए दबाएं', 'అతిథి. సైన్ అప్‌కి నొక్కండి'),
                    onTap: () => router.push(const R(N.signUp)),
                    child: Row(
                      children: [
                        Container(
                          width: 40,
                          height: 40,
                          decoration: const BoxDecoration(color: WColor.primaryTint, shape: BoxShape.circle),
                          alignment: Alignment.center,
                          child: const WIconView(WIcon.user, size: 18, color: WColor.primaryStrong),
                        ),
                        const SizedBox(width: 10),
                        WText(store.t('Guest', 'मेहमान', 'అతిథి'), WType.title, size: 18),
                      ],
                    ),
                  ),
                const Spacer(),
                OnlineSwitch(online: store.online, label: store.online ? store.t('Online', 'ऑनलाइन', 'ఆన్‌లైన్') : store.t('Offline', 'ऑफ़लाइन', 'ఆఫ్‌లైన్'), set: _setOnline),
                if (store.registered) const WNotificationBell(),
              ],
            ),
          ),
          Expanded(
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(WSpace.gutterCaptain, 12, WSpace.gutterCaptain, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  AnimatedContainer(
                    key: workAreaChipKey,
                    duration: const Duration(milliseconds: 380),
                    curve: Curves.easeOut,
                    decoration: ShapeDecoration(
                      shape: const StadiumBorder(),
                      shadows: [if (store.chipGlow) BoxShadow(color: WColor.primary.withValues(alpha: 0.45), blurRadius: 18, spreadRadius: 2)],
                    ),
                    child: const WorkAreaChip(),
                  ),
                  if (store.lowSignal) ...[
                    const SizedBox(height: 14),
                    _alertBox(
                      WIcon.battery,
                      Tone.wait,
                      store.t('Battery 12%.', 'बैटरी 12%।', 'బ్యాటరీ 12%.'),
                      store.t('Plug in soon. Jobs stop at 5%.', 'जल्दी चार्ज करें। 5% पर काम रुक जाएगा।', 'త్వరగా ఛార్జ్ చేయండి. 5% వద్ద పనులు ఆగుతాయి.'),
                    ),
                    const SizedBox(height: 14),
                    _alertBox(
                      WIcon.wifiOff,
                      Tone.error,
                      store.t('No internet.', 'इंटरनेट नहीं।', 'ఇంటర్నెట్ లేదు.'),
                      store.t(
                        '2 photos saved on phone. They upload when signal comes back.',
                        '2 फ़ोटो फ़ोन में सेव हैं। सिग्नल आने पर अपलोड होंगी।',
                        '2 ఫోటోలు ఫోన్‌లో ఉన్నాయి. సిగ్నల్ వచ్చాక అప్‌లోడ్ అవుతాయి.',
                      ),
                    ),
                  ],
                  const SizedBox(height: 14),
                  if (store.signedUp)
                    if (store.todayJobs.isEmpty)
                      WCard(
                        padding: 18,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            WText(store.t('Today', 'आज', 'ఈరోజు'), WType.body),
                            const SizedBox(height: 10),
                            // 16 Dec 2026 (Aman): a payroll Captain is on salary, so the day shows jobs done, not rupees.
                            store.payrollCaptain
                                ? WText(store.t('${store.jobsToday} done', '${store.jobsToday} पूरे', '${store.jobsToday} పూర్తి'), WType.hugeMoney, mono: true)
                                : WText(Fmt.rupees(store.online || store.jobsToday > 0 ? store.earnedToday : 0), WType.hugeMoney, mono: true),
                            const SizedBox(height: 10),
                            Row(
                              children: [
                                _stat(WIcon.check, Tone.ok, store.isLive&&store.jobLimit==0?'${store.jobsToday}':'${store.jobsToday} ${store.t('of', '/', '/')} ${store.jobLimit}', store.t('Jobs done', 'काम पूरे', 'పూర్తైన పనులు')),
                                const SizedBox(width: 10),
                                _stat(WIcon.star, Tone.info, store.rating.toStringAsFixed(1), store.t('Rating', 'रेटिंग', 'రేటింగ్')),
                              ],
                            ),
                          ],
                        ),
                      )
                    else ...[
                      // Once jobs come in, money/jobs/rating shrink to one line and the day's plan takes the space.
                      Pressable(
                        onTap: () => router.tab = 2,
                        child: Container(
                          padding: const EdgeInsets.symmetric(vertical: 12),
                          decoration: outlinedDecoration(radius: 16),
                          child: Row(
                            children: [
                              if (!store.payrollCaptain) ...[
                                _miniStat(WIcon.rupee, Fmt.rupees(store.earnedToday), store.t('Today', 'आज', 'ఈరోజు')),
                                Container(width: 1, height: 30, color: WColor.divider),
                              ],
                              _miniStat(WIcon.check, store.isLive&&store.jobLimit==0?'${store.jobsToday}':'${store.jobsToday}/${store.jobLimit}', store.t('Jobs', 'काम', 'పనులు')),
                              Container(width: 1, height: 30, color: WColor.divider),
                              _miniStat(WIcon.star, store.rating.toStringAsFixed(1), store.t('Rating', 'रेटिंग', 'రేటింగ్')),
                            ],
                          ),
                        ),
                      ),
                      const SizedBox(height: 14),
                      const DayPlan(),
                    ]
                  else ...[
                    const _WelcomeBanner(),
                    if (store.registered && store.isLive && store.underReview && (!store.captainAreaEnabled || store.hasServiceArea)) ...[
                      const SizedBox(height: 14),
                      const ReviewStatusCard(),
                    ] else if (store.registered) ...[
                      const SizedBox(height: 14),
                      WCard(
                        onTap: () {
                          store.set(() => store.kycFromJob = false);
                          if(store.captainAreaEnabled&&!store.hasServiceArea){router.go(N.workSetup);}else if(store.isLive&&store.underReview){showReviewNotice(context);}else{router.push(const R(N.steps));}
                        },
                        child: Row(
                          children: [
                            const WIconBox(WIcon.idCard, size: 48, tone: Tone.wait),
                            const SizedBox(width: 14),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  WText(store.captainAreaEnabled&&!store.hasServiceArea?'Set your serving area':store.isLive&&store.underReview?'Documents under review':store.t('Finish KYC to take jobs', 'काम लेने के लिए KYC पूरा करें', 'పనులకు KYC పూర్తి చేయండి'), WType.title, size: 17),
                                  const SizedBox(height: 3),
                                  WText(store.isLive&&store.underReview&&(!store.captainAreaEnabled||store.hasServiceArea)?'Admin approval is needed before you can work.':'${store.kycStagesDone}/${store.kycStageCount} · ${store.captainAreaEnabled?'Documents, payout, serving area':store.trainingEnabled ? store.t('Aadhaar, photo, bank, training', 'आधार, फ़ोटो, बैंक, ट्रेनिंग', 'ఆధార్, ఫోటో, బ్యాంక్, శిక్షణ') : store.t('Aadhaar, photo, bank', 'आधार, फ़ोटो, बैंक', 'ఆధార్, ఫోటో, బ్యాంక్')}', WType.caption),
                                ],
                              ),
                            ),
                            const WIconView(WIcon.chevron, size: 14, color: WColor.secondary),
                          ],
                        ),
                      ),
                    ],
                  ],
                  if (limitReached && store.online && store.signedUp) ...[
                    const SizedBox(height: 14),
                    Container(
                      padding: const EdgeInsets.all(16),
                      decoration: BoxDecoration(color: WColor.primaryTint, borderRadius: BorderRadius.circular(14)),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const WIconView(WIcon.calendar, size: 17),
                          const SizedBox(width: 12),
                          Expanded(
                            child: WRich(
                              [
                                (
                                  store.t(
                                    'Day ${store.levelDay} limit done: ${store.jobsToday} of ${store.jobLimit}. ',
                                    'दिन ${store.levelDay} की सीमा पूरी: ${store.jobsToday}/${store.jobLimit}। ',
                                    'రోజు ${store.levelDay} పరిమితి పూర్తి: ${store.jobsToday}/${store.jobLimit}. ',
                                  ),
                                  bold,
                                ),
                                (store.t('All good ratings? Tomorrow you get 6 to 8 jobs.', 'सब रेटिंग अच्छी? कल 6 से 8 काम मिलेंगे।', 'అన్ని రేటింగ్‌లు బాగుంటే రేపు 6 నుండి 8 పనులు.'), null),
                              ],
                              WType.caption,
                              color: WColor.inverse,
                              size: 14.5,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ] else if (store.payrollCaptain && !hasPlan)
                    // 15 Dec 2026 (Aman): a payroll Captain never goes online; the team plans their day.
                    Padding(
                      padding: const EdgeInsets.only(top: 34),
                      child: Column(
                        children: [
                          const WIconView(WIcon.calendar, size: 34, color: WColor.secondary),
                          const SizedBox(height: 8),
                          WText(store.t('No jobs planned for today yet', 'आज के लिए अभी कोई काम नहीं', 'ఈరోజుకి ఇంకా పనులు లేవు'), WType.section, weight: semibold),
                          const SizedBox(height: 8),
                          WText(store.t('Jobs the WashKrew team plans for you show up here by themselves.', 'WashKrew टीम जो काम देगी, वो यहाँ अपने आप दिखेंगे।', 'WashKrew టీమ్ ఇచ్చే పనులు ఇక్కడ ఆటోమేటిక్‌గా కనిపిస్తాయి.'), WType.body),
                        ],
                      ),
                    )
                  else if (!store.online && !hasPlan)
                    Padding(
                      padding: const EdgeInsets.only(top: 34),
                      child: Column(
                        children: [
                          const WIconView(WIcon.power, size: 34, color: WColor.secondary),
                          const SizedBox(height: 8),
                          WText(store.t('You’re offline', 'आप ऑफ़लाइन हैं', 'మీరు ఆఫ్‌లైన్‌లో ఉన్నారు'), WType.section, weight: semibold),
                          const SizedBox(height: 8),
                          WText(store.t('Go online to get jobs near you', 'पास के काम पाने के लिए ऑनलाइन जाएं', 'దగ్గరి పనుల కోసం ఆన్‌లైన్‌కి వెళ్ళండి'), WType.body),
                        ],
                      ),
                    ),
                ],
              ),
            ),
          ),
          if (store.online && !store.lowSignal && !(limitReached && store.signedUp))
            _LiveStrip(text: store.t('Online · Looking for jobs near you', 'ऑनलाइन · आपके पास काम ढूँढ रहे हैं', 'ఆన్‌లైన్ · మీ దగ్గర పనులు వెతుకుతున్నాం')),
          if (!store.online && !hasPlan && !store.payrollCaptain)
            WFooter(
              child: WButton(store.t('Go online', 'ऑनलाइन जाएं', 'ఆన్‌లైన్‌కి వెళ్ళండి'), icon: WIcon.power, size: ButtonSize.captain, onTap: () => _setOnline(true)),
            ),
        ],
      ),
    );
  }
}

/// Soft welcome for guests and new captains, with a quiet hint of what's possible.
class _WelcomeBanner extends StatelessWidget {
  const _WelcomeBanner();
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    return Container(
      padding: const EdgeInsets.fromLTRB(18, 18, 58, 18),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(18),
        gradient: const LinearGradient(colors: [WColor.primaryTint, Color(0xFFFFF6E3)], begin: Alignment.topLeft, end: Alignment.bottomRight),
      ),
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  const WIconView(WIcon.sparkleFill, size: 14, color: WColor.primaryStrong),
                  const SizedBox(width: 8),
                  Flexible(
                    child: WText(
                      store.registered
                          ? store.t('Welcome, ${store.firstName}', 'स्वागत है, ${store.firstName}', 'స్వాగతం, ${store.firstName}')
                          : store.t('Welcome to ${Brand.name}', '${Brand.name} में स्वागत है', '${Brand.name} కి స్వాగతం'),
                      WType.label,
                      color: WColor.primaryStrong,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              WRich(
                [
                  (store.t('Captains here earn up to ', 'यहाँ कैप्टन महीने में ', 'ఇక్కడ కెప్టెన్లు నెలకు '), null),
                  ('₹80,000', bold),
                  (store.t(' a month.', ' तक कमाते हैं।', ' వరకు సంపాదిస్తారు.'), null),
                ],
                WType.title,
                color: WColor.heading,
                size: 18,
              ).withWeight(FontWeight.w400),
              const SizedBox(height: 8),
              WText(store.t('Your hours, jobs near home, money every night.', 'आपका समय, घर के पास काम, हर रात पैसे।', 'మీ సమయం, ఇంటి దగ్గర పని, ప్రతి రాత్రి డబ్బు.'), WType.caption),
            ],
          ),
          Positioned(right: -44, bottom: -4, child: WIconView(WIcon.figure, size: 54, color: WColor.primary.withValues(alpha: 0.14))),
        ],
      ),
    );
  }
}

extension on WRich {
  /// WRich with the base weight lowered (title type is semibold by default).
  Widget withWeight(FontWeight w) => Builder(
    builder: (c) {
      final base = wStyle(k, color: color, size: size).copyWith(fontWeight: w);
      return Text.rich(
        TextSpan(
          children: [
            for (final s in spans)
              TextSpan(
                text: s.$1,
                style: s.$2 == null ? base : base.copyWith(fontWeight: s.$2),
              ),
          ],
        ),
      );
    },
  );
}

// MARK: Online / Offline switch with a subtle, always-on animation

/// Online: a green dot sends out a slow ripple ("you're live").
/// Offline: a grey dot gently breathes and the switch glows softly ("tap to go online").
class OnlineSwitch extends StatelessWidget {
  const OnlineSwitch({super.key, required this.online, required this.label, required this.set});
  final bool online;
  final String label;
  final ValueChanged<bool> set;
  @override
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      SizedBox(
        width: 14,
        height: 14,
        child: Pulse(
          key: ValueKey(online),
          duration: Duration(milliseconds: online ? 1600 : 1400),
          reverse: !online,
          builder: (c, t) => Stack(
            alignment: Alignment.center,
            children: [
              if (online)
                Transform.scale(
                  scale: 1 + 1.6 * t,
                  child: Opacity(
                    opacity: 0.8 * (1 - t),
                    child: Container(
                      width: 10,
                      height: 10,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        border: Border.all(color: WColor.success, width: 2),
                      ),
                    ),
                  ),
                ),
              Opacity(
                opacity: online ? 1 : 1 - 0.65 * t,
                child: Container(
                  width: 10,
                  height: 10,
                  decoration: BoxDecoration(shape: BoxShape.circle, color: online ? WColor.success : WColor.muted),
                ),
              ),
            ],
          ),
        ),
      ),
      const SizedBox(width: 8),
      WText(label, WType.title, color: online ? WColor.heading : WColor.secondary),
      const SizedBox(width: 6),
      Pulse(
        key: ValueKey('g$online'),
        duration: Duration(milliseconds: online ? 1600 : 1400),
        builder: (c, t) => Container(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(16),
            boxShadow: [
              BoxShadow(
                color: (online ? WColor.success : WColor.primary).withValues(alpha: online ? 0.1 + 0.35 * t : 0.35 * t),
                blurRadius: 2 + 6 * t,
              ),
            ],
          ),
          child: WToggle(on: online, onChanged: set, tint: WColor.success),
        ),
      ),
      const SizedBox(width: 4),
    ],
  );
}

// MARK: Today's plan (calendar): one job after another, by time

int _minutes(String t) {
  final p = t.split(':').map(int.tryParse).toList();
  return (p.isNotEmpty ? p[0] ?? 0 : 0) * 60 + (p.length > 1 ? p[1] ?? 0 : 0);
}

/// Where a job is in its time window.
enum _PhaseKind { none, open, soon, late }

class _Phase {
  const _Phase(this.kind, {this.left = 0, this.over = 0, this.frac = 0});
  static const none = _Phase(_PhaseKind.none);

  /// none: done, or the window hasn't opened · open: more than 30 min left ·
  /// soon: 30 min or less left · late: window is over, job not done.
  final _PhaseKind kind;
  final int left;
  final int over;
  final double frac;
  int get level => kind.index;
}

const _amber = Color(0xFFE8890C);

/// A simple day calendar: time on the left, a line with dots, and each job as a compact card.
/// A done job shows a small summary; any other job opens "Go to vehicle". As soon as a job's
/// time window opens its card shows a live countdown: blue while there's time, amber at 30 min
/// left, red and counting up once late. Window opens / 25 min left / late send notifications.
class DayPlan extends StatefulWidget {
  const DayPlan({super.key});
  @override
  State<DayPlan> createState() => _DayPlanState();
}

class _DayPlanState extends State<DayPlan> {
  late final Timer _tick;

  @override
  void initState() {
    super.initState();
    _tick = Timer.periodic(const Duration(seconds: 1), (_) {
      if (!mounted) return;
      _checkAlerts();
      setState(() {});
    });
  }

  @override
  void dispose() {
    _tick.cancel();
    super.dispose();
  }

  /// Start and end of a job's window ("8–10", "9:30–11:30") on the plan's day.
  static (DateTime, DateTime)? window(Job j, DateTime day) {
    final parts = j.window.split('–');
    if (parts.length != 2) return null;
    final d0 = startOfDay(day);
    return (d0.add(Duration(minutes: _minutes(parts[0]))), d0.add(Duration(minutes: _minutes(parts[1]))));
  }

  _Phase _phase(Job j, DateTime now) {
    final w = window(j, now);
    if (j.status == JobStatus.done || j.cancelled || w == null || now.isBefore(w.$1)) return _Phase.none;
    final left = (w.$2.difference(now).inMilliseconds / 1000).ceil();
    final frac = (now.difference(w.$1).inMilliseconds / w.$2.difference(w.$1).inMilliseconds).clamp(0.0, 1.0);
    if (left <= 0) return _Phase(_PhaseKind.late, over: -left);
    return _Phase(left <= 30 * 60 ? _PhaseKind.soon : _PhaseKind.open, left: left, frac: frac);
  }

  /// The captain has reached the vehicle and started this job.
  bool _started(Job j) => j.status == JobStatus.now && context.store.ownerNoteHeard;

  /// Window opened → "time to start"; 25 min left and not started → reminder; window over → late.
  void _checkAlerts() {
    final store = context.store;
    final now = store.planNow;
    for (final j in store.todayJobs.where((j) => j.status != JobStatus.done && !j.cancelled).toList()) {
      final w = window(j, now);
      if (w == null || now.isBefore(w.$1)) continue;
      final left = w.$2.difference(now).inSeconds;
      if (store.planAlerts.add('open-${j.id}')) {
        // Only announce a window that opened just now (not ones already running at launch).
        if (now.difference(w.$1).inSeconds < 120 && !_started(j)) store.notify(WNotifKind.windowOpen, job: j);
      }
      if (left <= 0) {
        if (store.planAlerts.add('late-${j.id}') && !_started(j)) store.notify(WNotifKind.runningLate, job: j);
      } else if (left <= 25 * 60 && store.planAlerts.add('soon-${j.id}') && !_started(j)) {
        store.notify(WNotifKind.finishSoon, job: j);
      }
    }
  }

  int _shakeKey(Job j, _Phase ph) => switch (ph.kind) {
    _PhaseKind.soon => ph.left <= 25 * 60 && !_started(j) ? 3 : 2,
    _PhaseKind.late => 4,
    _ => ph.level,
  };

  void _open(Job j) {
    final store = context.store, router = context.router;
    if (j.cancelled) return;
    switch (j.status) {
      case JobStatus.done:
        showWSheet<void>(context, height: 330, gutter: 20, builder: (_) => _DoneJobSheet(job: j));
      case JobStatus.now:
        if(store.isLive){store.resumeWork(router,orderId:j.id);}else{router.go(N.goToVehicle);}
      case JobStatus.next:
        // Captain chose to do this one first: it becomes the current job.
        // 6 Dec (Aman): before its window, warn but allow (confirmEarlyStart).
        confirmEarlyStart(context, j.id).then((ok) {
          if (!ok || !mounted) return;
          store.startJob(j.id);
          if(store.isLive){store.resumeWork(router,orderId:j.id);}else{router.go(N.goToVehicle);}
        });
    }
  }

  static String _clock(DateTime d) {
    final h = d.hour % 12 == 0 ? 12 : d.hour % 12;
    return '$h:${d.minute.toString().padLeft(2, '0')} ${d.hour < 12 ? 'AM' : 'PM'}';
  }

  Widget _dot(JobStatus s) => switch (s) {
    JobStatus.done => Container(
      width: 24,
      height: 24,
      decoration: const BoxDecoration(color: WColor.success, shape: BoxShape.circle),
      alignment: Alignment.center,
      child: const WIconView(WIcon.check, size: 11, color: WColor.onSuccess, weight: bold),
    ),
    JobStatus.now => Container(
      width: 24,
      height: 24,
      decoration: BoxDecoration(color: WColor.primary, shape: BoxShape.circle, boxShadow: [BoxShadow(color: WColor.primary.withValues(alpha: 0.25), spreadRadius: 5)]),
      alignment: Alignment.center,
      child: Container(width: 9, height: 9, decoration: const BoxDecoration(color: WColor.white, shape: BoxShape.circle)),
    ),
    JobStatus.next => Container(
      width: 24,
      height: 24,
      decoration: BoxDecoration(color: WColor.white, shape: BoxShape.circle, border: Border.all(color: WColor.muted, width: 2.5)),
    ),
  };

  Widget _card(Job j, _Phase ph, DateTime now) {
    final store = context.store;
    final isNow = j.status == JobStatus.now && !j.cancelled, done = j.status == JobStatus.done;
    if (j.cancelled) return _cancelledCard(j);
    // v2 (13 Nov): recurring (monthly) visits are gold, unless a warning colour applies.
    final gilded = j.extras.monthly && ph.level < 2 && !done;
    final edge = ph.level == 3 ? WColor.destructive : (ph.level == 2 ? _amber : (gilded ? (isNow ? gold : goldBorder) : (isNow ? WColor.primary : WColor.border)));
    final fill = ph.level == 3 ? WColor.errorTint : (ph.level == 2 ? WColor.waitTint : (gilded ? goldTint : (isNow ? WColor.primaryTint : (done ? WColor.canvas : WColor.white))));
    final w = window(j, now);
    return Pressable(
      onTap: () => _open(j),
      // A short shake when it turns urgent (30 min left, 25 min reminder, late).
      child: _ShakeOnChange(
        trigger: _shakeKey(j, ph),
        child: Opacity(
          opacity: done ? 0.8 : 1,
          child: AnimatedContainer(
            duration: const Duration(milliseconds: 400),
            curve: Curves.easeOutBack,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
            decoration: outlinedDecoration(radius: 14, fill: fill, stroke: edge, width: isNow || ph.level >= 2 ? 2 : 1),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    WIconView(WIcon.location, size: 13, color: done ? WColor.muted : WColor.primaryStrong),
                    const SizedBox(width: 6),
                    Expanded(child: WText(j.society, WType.title, size: 16, maxLines: 1, color: done ? WColor.secondary : WColor.heading)),
                    if (j.extras.monthly && !done) ...[const RecurringTag(), const SizedBox(width: 8)],
                    if (!context.store.payrollCaptain) WText(Fmt.rupees(j.pay), WType.title, size: 16, mono: true, color: done ? WColor.secondary : WColor.heading),
                  ],
                ),
                const SizedBox(height: 6),
                Row(
                  children: [
                    WIconView(j.isBike ? WIcon.bike : WIcon.carFill, size: 13, color: done ? WColor.muted : WColor.secondary),
                    const SizedBox(width: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                      decoration: BoxDecoration(borderRadius: BorderRadius.circular(5), border: Border.all(color: done ? WColor.border : WColor.heading, width: 1.2)),
                      child: Text(j.plate, style: wStyle(WType.label, weight: semibold, size: 13, color: done ? WColor.secondary : WColor.heading).copyWith(letterSpacing: 1)),
                    ),
                    const SizedBox(width: 8),
                    Expanded(child: WText('${j.tower} · ${j.floor}', WType.caption, size: 13.5, maxLines: 1)),
                    if (j.flexible && !done) ...[_FlexTag(), const SizedBox(width: 6)],
                    if (done)
                      WText(store.t('Done', 'पूरा', 'పూర్తి'), WType.small, color: WColor.onSuccess, weight: semibold)
                    else
                      WIconView(WIcon.chevron, size: 11, color: isNow ? WColor.primaryStrong : WColor.muted),
                  ],
                ),
                // Timer appears as soon as the job's time window starts.
                if (ph.kind != _PhaseKind.none)
                  Padding(
                    padding: const EdgeInsets.only(top: 10),
                    child: FadeIn(offset: -8, child: _WindowTimerRow(phase: ph, started: _started(j), windowEnd: w == null ? '' : _clock(w.$2))),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  /// Owner cancelled: stays in its place, muted and struck through.
  Widget _cancelledCard(Job j) {
    final store = context.store;
    const strike = TextDecoration.lineThrough;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
      decoration: outlinedDecoration(radius: 14, fill: WColor.canvas, stroke: WColor.border),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(children: [
            Expanded(child: WText(j.society, WType.title, size: 16, maxLines: 1, color: WColor.muted, decoration: strike)),
            if (!context.store.payrollCaptain) WText(Fmt.rupees(j.pay), WType.title, size: 16, mono: true, color: WColor.muted, decoration: strike),
          ]),
          const SizedBox(height: 6),
          Row(children: [
            WText(Fmt.plate(j.plate), WType.caption, size: 13.5, color: WColor.muted, decoration: strike),
            const Spacer(),
            WText(
              j.tripPaid ? store.t('Cancelled · trip paid', 'रद्द · सफ़र के पैसे', 'రద్దు · ప్రయాణం చెల్లింపు') : store.t('Cancelled by owner', 'मालिक ने रद्द किया', 'యజమాని రద్దు చేశారు'),
              WType.small,
              color: WColor.secondary,
              weight: semibold,
            ),
          ]),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store;
    final now = store.planNow;
    // Only today's jobs; later days wait in the Jobs tab until their day starts.
    final jobs = store.todayJobs..sort((a, b) => _minutes(a.time).compareTo(_minutes(b.time)));
    final active = jobs.where((j) => !j.cancelled).toList();
    final done = active.where((j) => j.status == JobStatus.done).length;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  WText(store.t('Today’s plan', 'आज का प्लान', 'ఈరోజు ప్లాన్'), WType.section, weight: semibold, size: 21),
                  const SizedBox(height: 2),
                  WText('${_clock(now)} · ${store.t('$done of ${active.length} done', '${active.length} में से $done पूरे', '${active.length} లో $done పూర్తి')}', WType.caption, mono: true),
                ],
              ),
            ),
            if (planClockTest && !store.isLive)
              // TEST ONLY: jump the plan clock ahead to see the timer states.
              Pressable(
                onTap: () => store.set(() => store.planSkipSeconds += 5 * 60),
                child: Container(
                  height: 26,
                  margin: const EdgeInsets.only(right: 8),
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  decoration: ShapeDecoration(shape: StadiumBorder(side: BorderSide(color: WColor.destructive.withValues(alpha: 0.5)))),
                  alignment: Alignment.center,
                  child: const WText('TEST +5 min', WType.small, color: WColor.destructive, weight: semibold),
                ),
              ),
            Container(
              width: 36,
              height: 36,
              decoration: const BoxDecoration(color: WColor.primaryTint, shape: BoxShape.circle),
              alignment: Alignment.center,
              child: const WIconView(WIcon.calendar, size: 18, color: WColor.primaryStrong),
            ),
          ],
        ),
        const SizedBox(height: 12),
        for (final (i, j) in jobs.indexed)
          Builder(
            builder: (context) {
              final ph = _phase(j, now);
              final m = _minutes(j.time), h = m ~/ 60;
              return IntrinsicHeight(
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    SizedBox(
                      width: 46,
                      child: Padding(
                        padding: const EdgeInsets.only(top: 12),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.end,
                          children: [
                            WText('${h % 12 == 0 ? 12 : h % 12}:${(m % 60).toString().padLeft(2, '0')}', WType.title, size: 17, mono: true, color: j.status == JobStatus.done || j.cancelled ? WColor.muted : WColor.heading, decoration: j.cancelled ? TextDecoration.lineThrough : null),
                            WText(h < 12 ? 'AM' : 'PM', WType.small),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    SizedBox(
                      width: 26,
                      child: Column(
                        children: [
                          const SizedBox(height: 12),
                          Stack(
                            clipBehavior: Clip.none,
                            alignment: Alignment.center,
                            children: [
                              if (j.cancelled)
                                Container(
                                  width: 24,
                                  height: 24,
                                  decoration: BoxDecoration(color: WColor.canvas, shape: BoxShape.circle, border: Border.all(color: WColor.border, width: 2)),
                                  alignment: Alignment.center,
                                  child: const WIconView(WIcon.close, size: 11, color: WColor.muted, weight: bold),
                                )
                              else
                                _dot(j.status),
                              if (ph.level >= 2) _AlertRing(color: ph.level == 3 ? WColor.destructive : _amber),
                            ],
                          ),
                          if (i < jobs.length - 1) Expanded(child: Container(width: 3, color: j.status == JobStatus.done ? WColor.success : WColor.border)),
                        ],
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Padding(padding: EdgeInsets.only(bottom: i == jobs.length - 1 ? 0 : 10), child: _card(j, ph, now)),
                    ),
                  ],
                ),
              );
            },
          ),
      ],
    );
  }
}

/// Live countdown inside a plan card: blue while there's time, amber at 30 min left
/// (gently breathing), red and counting up once late. A thin bar shows how much of the window is used.
class _WindowTimerRow extends StatelessWidget {
  const _WindowTimerRow({required this.phase, required this.started, required this.windowEnd});
  final _Phase phase;
  final bool started;
  final String windowEnd;

  static String mmss(int s) => s >= 3600 ? '${s ~/ 3600}h ${((s % 3600) ~/ 60).toString().padLeft(2, '0')}m' : '${(s ~/ 60).toString().padLeft(2, '0')}:${(s % 60).toString().padLeft(2, '0')}';

  @override
  Widget build(BuildContext context) {
    final store = context.store;
    final tint = switch (phase.kind) {
      _PhaseKind.late => WColor.destructive,
      _PhaseKind.soon => _amber,
      _ => WColor.primaryStrong,
    };
    final urgent = phase.level >= 2;
    final label = switch (phase.kind) {
      _PhaseKind.open || _PhaseKind.soon => '${mmss(phase.left)} ${store.t('left', 'बाकी', 'మిగిలింది')}',
      _PhaseKind.late => '${store.t('Late', 'लेट', 'ఆలస్యం')} ${mmss(phase.over)}',
      _PhaseKind.none => '',
    };
    final note = switch (phase.kind) {
      _PhaseKind.open => started ? store.t('In progress', 'चल रहा है', 'జరుగుతోంది') : store.t('Finish by $windowEnd', '$windowEnd तक पूरा करें', '$windowEnd లోపు పూర్తి చేయండి'),
      _PhaseKind.soon =>
        started
            ? store.t('Finish soon', 'जल्दी पूरा करें', 'త్వరగా పూర్తి చేయండి')
            : phase.left <= 25 * 60
            ? store.t('Not started! Go now', 'शुरू नहीं किया! अभी जाएं', 'మొదలుపెట్టలేదు! ఇప్పుడే వెళ్ళండి')
            : store.t('Hurry up', 'जल्दी करें', 'త్వరపడండి'),
      _PhaseKind.late => store.latePenalties ? store.t('−₹1 every late minute', 'हर लेट मिनट −₹1', 'ప్రతి ఆలస్య నిమిషం −₹1') : store.t('Late. Finish it today', 'लेट। आज ही पूरा करें', 'ఆలస్యం. ఈరోజే పూర్తి చేయండి'),
      _PhaseKind.none => '',
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Pulse(
              key: ValueKey(urgent),
              duration: Duration(milliseconds: urgent ? 700 : 1200),
              builder: (c, t) => Transform.scale(
                scale: urgent ? 1 + 0.05 * t : 1,
                alignment: Alignment.centerLeft,
                child: Container(
                  height: 26,
                  padding: const EdgeInsets.symmetric(horizontal: 9),
                  decoration: ShapeDecoration(color: tint.withValues(alpha: 0.12), shape: StadiumBorder(side: BorderSide(color: tint.withValues(alpha: urgent ? 0.6 : 0.25)))),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Opacity(opacity: 1 - 0.75 * t, child: Container(width: 6, height: 6, decoration: BoxDecoration(color: tint, shape: BoxShape.circle))),
                      const SizedBox(width: 5),
                      WIconView(WIcon.timer, size: 12, color: tint, weight: semibold),
                      const SizedBox(width: 5),
                      WText(label, WType.label, weight: bold, size: 13, color: tint, mono: true),
                    ],
                  ),
                ),
              ),
            ),
            const SizedBox(width: 4),
            Expanded(child: WText(note, WType.small, color: urgent ? tint : WColor.secondary, weight: urgent ? semibold : FontWeight.w400, maxLines: 1, align: TextAlign.right)),
          ],
        ),
        if (phase.kind != _PhaseKind.late) ...[
          const SizedBox(height: 6),
          ClipRRect(
            borderRadius: BorderRadius.circular(2),
            child: SizedBox(
              height: 4,
              child: Stack(children: [Container(color: tint.withValues(alpha: 0.15)), FractionallySizedBox(widthFactor: phase.frac, child: Container(color: tint))]),
            ),
          ),
        ],
      ],
    );
  }
}

/// Ripple around a timeline dot when a job is running out of time.
class _AlertRing extends StatelessWidget {
  const _AlertRing({required this.color});
  final Color color;
  @override
  Widget build(BuildContext context) => IgnorePointer(
    child: Pulse(
      duration: const Duration(milliseconds: 1300),
      reverse: false,
      builder: (c, t) => Transform.scale(
        scale: 1 + 0.9 * t,
        child: Opacity(
          opacity: 0.8 * (1 - t),
          child: Container(width: 24, height: 24, decoration: BoxDecoration(shape: BoxShape.circle, border: Border.all(color: color, width: 2))),
        ),
      ),
    ),
  );
}

/// Shakes its child sideways once whenever [trigger] changes.
class _ShakeOnChange extends StatefulWidget {
  const _ShakeOnChange({required this.trigger, required this.child});
  final int trigger;
  final Widget child;
  @override
  State<_ShakeOnChange> createState() => _ShakeOnChangeState();
}

class _ShakeOnChangeState extends State<_ShakeOnChange> with SingleTickerProviderStateMixin {
  late final _c = AnimationController(vsync: this, duration: const Duration(milliseconds: 360));
  static const _keys = [0.0, -7, 7, -5, 5, -2, 0];

  @override
  void didUpdateWidget(_ShakeOnChange old) {
    super.didUpdateWidget(old);
    if (old.trigger != widget.trigger && widget.trigger >= 2) _c.forward(from: 0);
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _c,
    builder: (c, child) {
      final p = _c.value * (_keys.length - 1);
      final i = p.floor().clamp(0, _keys.length - 2);
      final x = _keys[i] + (_keys[i + 1] - _keys[i]) * (p - i);
      return Transform.translate(offset: Offset(_c.isAnimating ? x.toDouble() : 0, 0), child: child);
    },
    child: widget.child,
  );
}

/// Small pop-up for a finished job.
class _DoneJobSheet extends StatelessWidget {
  const _DoneJobSheet({required this.job});
  final Job job;
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Container(
              width: 44,
              height: 44,
              decoration: const BoxDecoration(color: WColor.success, shape: BoxShape.circle),
              alignment: Alignment.center,
              child: const WIconView(WIcon.check, size: 18, color: WColor.onSuccess, weight: bold),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  WText(store.t('Completed', 'पूरा हुआ', 'పూర్తయింది'), WType.section, weight: semibold),
                  WText('${job.time} · ${job.society}', WType.caption),
                ],
              ),
            ),
            if (!context.store.payrollCaptain) WText(Fmt.rupees(job.pay), WType.section, weight: semibold, mono: true),
          ],
        ),
        const SizedBox(height: 14),
        Row(
          children: [
            WPlate(job.plate),
            const SizedBox(width: 10),
            Expanded(child: WText(job.spot, WType.caption)),
          ],
        ),
        const SizedBox(height: 14),
        Row(
          children: [
            Expanded(
              child: WPhotoPlaceholder(height: 76, icon: job.isBike ? WIcon.bike : WIcon.car, tag: store.t('Before', 'पहले', 'ముందు')),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: WPhotoPlaceholder(height: 76, icon: WIcon.sparkle, tag: store.t('After', 'बाद', 'తర్వాత'), tagTone: Tone.ok),
            ),
          ],
        ),
        const SizedBox(height: 14),
        WBadge(store.t('Waiting for owner’s OK · paid tonight', 'मालिक की मंज़ूरी का इंतज़ार · आज रात भुगतान', 'యజమాని ఆమోదం కోసం · ఈ రాత్రి చెల్లింపు'), tone: Tone.wait, icon: WIcon.clock),
      ],
    );
  }
}

/// Slim, edge-to-edge strip shown only while online: a live green dot and one line.
class _LiveStrip extends StatelessWidget {
  const _LiveStrip({required this.text});
  final String text;
  @override
  Widget build(BuildContext context) => FadeIn(
    child: Container(
      height: 38,
      padding: const EdgeInsets.symmetric(horizontal: WSpace.gutterCaptain),
      decoration: BoxDecoration(
        color: WColor.successTint,
        border: Border(top: BorderSide(color: WColor.success.withValues(alpha: 0.35))),
      ),
      child: Row(
        children: [
          SizedBox(
            width: 16,
            height: 16,
            child: Pulse(
              duration: const Duration(milliseconds: 1500),
              reverse: false,
              builder: (c, t) => Stack(
                alignment: Alignment.center,
                children: [
                  Transform.scale(
                    scale: 1 + 1.4 * t,
                    child: Opacity(
                      opacity: 1 - t,
                      child: Container(
                        width: 9,
                        height: 9,
                        decoration: BoxDecoration(shape: BoxShape.circle, color: WColor.success.withValues(alpha: 0.35)),
                      ),
                    ),
                  ),
                  Container(
                    width: 9,
                    height: 9,
                    decoration: const BoxDecoration(shape: BoxShape.circle, color: WColor.success),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(child: WText(text, WType.label, color: WColor.onSuccess, size: 14, maxLines: 1)),
        ],
      ),
    ),
  );
}

// MARK: W22 New job alert: a stack of offers (W22b batched, W22h Hindi, W22t Telugu, W22m many)

const _offerSeconds = 60;

/// How long a missed card stays in the stack before it disappears.
const _missedLinger = 30;

class _Offer {
  _Offer(this.job, this.arrived);
  final Job job;
  DateTime arrived;
}

/// Every job that rings gets its own 60-second timer, shown inside its card. New jobs arriving
/// while the alert is open slide in behind the top card. Reject slides the top card behind the
/// stack; Accept adds it to today's jobs on Home. When a timer runs out the card stays, greyed
/// out with an "Opportunity missed" band, for 30 more seconds, then leaves the stack.
/// Phones can also swipe the top card either way; the web shows "See next job" instead.
class JobAlertScreen extends StatefulWidget {
  const JobAlertScreen({super.key, this.batched = false});
  final bool batched;
  @override
  State<JobAlertScreen> createState() => _JobAlertScreenState();
}

class _JobAlertScreenState extends State<JobAlertScreen> {
  final offers = <_Offer>[];
  DateTime now = DateTime.now();
  double drag = 0;
  bool newPill = false;
  bool handled = false;
  bool claiming = false;
  int acceptedHere = 0;
  Timer? _tick;
  final _timers = <Timer>[];
  final _missedSeen = <String>{};

  double _left(_Offer o) => (_offerSeconds - now.difference(o.arrived).inMilliseconds / 1000).clamp(0, _offerSeconds).toDouble();
  bool _isMissed(_Offer o) => _left(o) <= 0 || (context.store.isLive && context.store.offerOutcomes[o.job.id] != 'pending');
  bool get _topMissed => offers.isNotEmpty && _isMissed(offers.first);

  void _nudge() => context.store.ringJob();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _run());
  }

  void _run() {
    final store = context.store, router = context.router;
    if (store.isLive) return _runLive();
    // Only jobs that match "Where I work".
    final pool = offerPool.where(store.wantsJob).toList();
    if (pool.isEmpty) {
      handled = true;
      store.set(() => store.toast = store.t('No jobs in your area right now', 'अभी आपके इलाके में काम नहीं', 'ఇప్పుడు మీ ప్రాంతంలో పనులు లేవు'));
      router.pop();
      return;
    }
    setState(() => offers.add(_Offer(pool.first, DateTime.now())));
    _nudge();
    // Demo: more jobs ring while this one is open.
    final extra = pool.skip(1).take(store.extraOffers).toList();
    for (final (i, s) in [6, 13].indexed) {
      if (i >= extra.length) break;
      _timers.add(
        Timer(Duration(seconds: s), () {
          if (handled || !mounted) return;
          setState(() {
            offers.add(_Offer(extra[i], DateTime.now()));
            newPill = true;
          });
          store.notify(WNotifKind.newJob, job: extra[i], deliver: false);
          _nudge();
          _timers.add(Timer(const Duration(milliseconds: 1600), () => mounted ? setState(() => newPill = false) : null));
        }),
      );
    }
    _tick = Timer.periodic(const Duration(milliseconds: 100), (_) {
      if (handled || !mounted) return;
      setState(() => now = DateTime.now());
      // Time over: the job goes to someone else. The card stays greyed for 30 s, then leaves.
      for (final o in offers.where((o) => _isMissed(o) && _missedSeen.add(o.job.id))) {
        store.notify(WNotifKind.jobTaken, job: o.job, deliver: false);
        Device.buzz();
      }
      final gone = offers.where((o) => now.difference(o.arrived).inSeconds >= _offerSeconds + _missedLinger).toList();
      if (gone.isEmpty) return;
      setState(() => offers.removeWhere(gone.contains));
      if (offers.isEmpty) {
        handled = true;
        if (acceptedHere > 0) {
          router.home();
        } else {
          router.replace(const [R(N.jobMissed)]);
        }
      }
    });
  }

  /// Live: the server's offers ring here; each card's timer is its real expiry.
  _Offer _liveOffer(Job j) => _Offer(j, (context.store.offerExpiry[j.id] ?? DateTime.now().add(const Duration(seconds: _offerSeconds))).subtract(const Duration(seconds: _offerSeconds)));

  void _runLive() {
    final store = context.store, router = context.router;
    if (store.oneTimeOffers.isEmpty) {
      handled = true;
      router.pop();
      return;
    }
    // v2 (13 Nov): monthly jobs ring on their own gold screen, not here.
    setState(() => offers.addAll(store.oneTimeOffers.map(_liveOffer)));
    _nudge();
    _tick = Timer.periodic(const Duration(milliseconds: 100), (_) {
      if (handled || claiming || !mounted) return;
      setState(() => now = DateTime.now());
      // New offers slide in behind the top card.
      for(final offer in offers){
        final expiry=store.offerExpiry[offer.job.id];
        if(store.offerOutcomes[offer.job.id]=='pending'&&expiry!=null)offer.arrived=expiry.subtract(const Duration(seconds:_offerSeconds));
      }
      final fresh = store.oneTimeOffers.where((j) => !offers.any((o) => o.job.id == j.id)).toList();
      if (fresh.isNotEmpty) {
        setState(() {
          offers.addAll(fresh.map(_liveOffer));
          newPill = true;
        });
        _nudge();
        _timers.add(Timer(const Duration(milliseconds: 1600), () => mounted ? setState(() => newPill = false) : null));
      }
      if (offers.where((o) => _isMissed(o) && _missedSeen.add(o.job.id)).isNotEmpty) Device.buzz();
      final gone = offers.where((o) => store.offerOutcomes[o.job.id]!='pending'||now.difference(o.arrived).inSeconds >= _offerSeconds + _missedLinger).toList();
      if (gone.isEmpty) return;
      store.lastOfferOutcome=gone.any((o)=>store.offerOutcomes[o.job.id]=='taken')?'taken':gone.any((o)=>store.offerOutcomes[o.job.id]=='cancelled')?'cancelled':'expired';
      setState(() => offers.removeWhere(gone.contains));
      if (offers.isEmpty) {
        handled = true;
        if (acceptedHere > 0) {
          router.home();
        } else {
          router.replace(const [R(N.jobMissed)]);
        }
      }
    });
  }

  @override
  void dispose() {
    Device.stopJobRing();
    _tick?.cancel();
    for (final t in _timers) {
      t.cancel();
    }
    super.dispose();
  }

  void _leave() {
    Device.stopJobRing();
    if (handled) return;
    handled = true;
    context.router.home();
  }

  /// Reject: the top card goes to the back of the stack (its timer keeps running).
  /// With only one card left, Reject closes the alert.
  void _reject() {
    if (handled || claiming || offers.isEmpty) return;
    if (offers.length == 1) {
      if (context.store.isLive) context.store.liveReject(offers.first.job.id).catchError((Object _) {});
      _leave();
      return;
    }
    _sendBack(-1);
  }

  /// Carousel move: slide the top card out sideways, then let it settle in behind the others.
  void _sendBack(double direction) {
    if (offers.length < 2) {
      setState(() => drag = 0);
      return;
    }
    Device.buzz();
    setState(() => drag = direction * 600);
    Future.delayed(const Duration(milliseconds: 200), () {
      if (!mounted || offers.length < 2) return;
      setState(() {
        offers.add(offers.removeAt(0));
        drag = 0;
      });
    });
  }

  /// Small "Go offline": stops new jobs and closes the alert.
  void _goOffline() {
    if (handled) return;
    handled = true;
    final store = context.store;
    if (store.isLive) store.liveSetOnline(false).catchError((Object _) {});
    store.set(() {
      store.online = false;
      store.toast = store.t('You’re offline. No new jobs.', 'आप ऑफ़लाइन हैं। नए काम नहीं आएंगे।', 'మీరు ఆఫ్‌లైన్‌లో ఉన్నారు. కొత్త పనులు రావు.');
    });
    context.router.home();
  }

  /// Time to decide, inside the card.
  Widget _timeBar(_Offer o) {
    final store = context.store;
    final l = _left(o), f = l / _offerSeconds;
    final tint = f < 0.25 ? _amber : WColor.primaryStrong;
    final secs = l.ceil();
    return Padding(
      padding: const EdgeInsets.fromLTRB(2, 0, 2, 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              WIconView(WIcon.timer, size: 14, color: tint, weight: semibold),
              const SizedBox(width: 6),
              WText(store.t('Decide in', 'फ़ैसला करें', 'నిర్ణయించండి'), WType.caption, color: WColor.secondary),
              const Spacer(),
              WText('${secs ~/ 60}:${(secs % 60).toString().padLeft(2, '0')}', WType.title, color: tint, size: 17, mono: true),
            ],
          ),
          const SizedBox(height: 8),
          ClipRRect(
            borderRadius: BorderRadius.circular(3),
            child: SizedBox(
              height: 6,
              child: Stack(children: [Container(color: WColor.primaryTint), FractionallySizedBox(widthFactor: f, child: Container(color: tint))]),
            ),
          ),
        ],
      ),
    );
  }

  /// Accept: the job moves to Home (today's jobs) and the next offer shows.
  void _accept() {
    Device.stopJobRing();
    final store = context.store, router = context.router;
    if (handled || claiming || offers.isEmpty || _topMissed) return;
    final top = offers.first;
    if (!store.signedUp) {
      // First job: a quick KYC before accepting.
      handled = true;
      store.set(() => store.kycFromJob = true);
      router.replace(const [R(N.steps)]);
      return;
    }
    if (store.isLive) {
      setState(()=>claiming=true);
      // The server decides who gets it; the card leaves only once the claim succeeds.
      store.liveClaim(top.job.id).then((_) {
        if (!mounted) return;
        claiming=false;
        Device.buzz();
        setState(() {
          offers.removeWhere((o) => o.job.id == top.job.id);
          acceptedHere++;
        });
        if (offers.isEmpty) {
          handled = true;
          store.set(() => store.toast = store.t('Added to your jobs', 'आपके कामों में जोड़ा गया', 'మీ పనుల్లో చేర్చబడింది'));
            router.home();
        }
      }).catchError((Object _) {
        if (mounted) setState(() {claiming=false;});
      });
      return;
    }
    store.acceptOffer(top.job);
    Device.buzz();
    setState(() {
      offers.removeAt(0);
      acceptedHere++;
    });
    if (offers.isEmpty) {
      handled = true;
      store.set(() => store.toast = store.t('Added to your jobs', 'आपके कामों में जोड़ा गया', 'మీ పనుల్లో చేర్చబడింది'));
      Future.delayed(const Duration(milliseconds: 400), router.home);
    }
  }

  Widget _card(_Offer o, int i) {
    final store = context.store;
    final j = o.job;
    final isTop = i == 0;
    final missed = _isMissed(o);
    final card = Container(
      padding: const EdgeInsets.all(18),
      decoration: BoxDecoration(
        color: WColor.white,
        borderRadius: BorderRadius.circular(22),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: isTop ? 0.12 : 0.06),
            blurRadius: 12,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _timeBar(o),
          const SizedBox(height: 14),
          JobOfferDetails(job: j),
          if (widget.batched && isTop && offers.length == 1) ...[
            const SizedBox(height: 14),
            Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(color: WColor.successTint, borderRadius: BorderRadius.circular(14)),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const WIconView(WIcon.list, size: 15, color: WColor.onSuccess),
                  const SizedBox(width: 10),
                  Expanded(
                    child: WRich(
                      [
                        (store.t('Next to your current job. ', 'आपके अभी के काम के पास। ', 'మీ ప్రస్తుత పని పక్కనే. '), bold),
                        (store.t('Starts after you finish at 8:55 AM.', '8:55 AM पर ख़त्म होने के बाद शुरू।', '8:55 AM కి పూర్తయ్యాక మొదలు.'), null),
                      ],
                      WType.caption,
                      color: WColor.onSuccess,
                      size: 14.5,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
    // Missed: greyed out with a diagonal band, still in the stack for a while.
    final shownCard = !missed
        ? card
        : Stack(
            children: [
              Opacity(
                opacity: 0.55,
                child: ColorFiltered(
                  colorFilter: const ColorFilter.matrix([0.2126, 0.7152, 0.0722, 0, 0, 0.2126, 0.7152, 0.0722, 0, 0, 0.2126, 0.7152, 0.0722, 0, 0, 0, 0, 0, 1, 0]),
                  child: card,
                ),
              ),
              Positioned.fill(child: _MissedBand(text: store.t('Opportunity missed', 'मौका चूक गया', 'అవకాశం తప్పింది'))),
            ],
          );
    final dx = isTop ? drag : 0.0;
    Widget out = AnimatedContainer(
      duration: Duration(milliseconds: isTop && drag.abs() > 0 && drag.abs() < 600 ? 0 : 300),
      curve: Curves.easeOutCubic,
      transform: Matrix4.identity()..translateByDouble(dx, i * 14.0, 0, 1),
      transformAlignment: Alignment.bottomCenter,
      child: Transform.scale(
        scale: 1 - i * 0.05,
        alignment: Alignment.bottomCenter,
        child: Opacity(
          opacity: i == 0
              ? 1
              : i == 1
              ? 0.85
              : 0.6,
          child: shownCard,
        ),
      ),
    );
    // Phones: swipe the top card either way to see the next job. The web has no swipes.
    if (isTop && !kIsWeb) {
      out = GestureDetector(
        onHorizontalDragUpdate: (d) {
          if (offers.length > 1) setState(() => drag = (drag + d.delta.dx).clamp(-600, 600));
        },
        onHorizontalDragEnd: (d) {
          final v = d.primaryVelocity ?? 0;
          if (drag.abs() > 90 || v.abs() > 800) {
            _sendBack((drag + v / 10) < 0 ? -1 : 1);
          } else {
            setState(() => drag = 0);
          }
        },
        child: out,
      );
    }
    return out;
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store;
    final pad = MediaQuery.paddingOf(context);
    final shown = offers.take(3).toList();
    return Material(
      color: WColor.primary,
      child: Padding(
        padding: EdgeInsets.fromLTRB(WSpace.gutterCaptain, pad.top, WSpace.gutterCaptain, pad.bottom + 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 14),
              child: Row(
                children: [
                  Pressable(
                    label: store.t('Close', 'बंद करें', 'మూసివేయండి'),
                    onTap: _leave,
                    child: Container(
                      width: 36,
                      height: 36,
                      decoration: const BoxDecoration(color: Colors.white24, shape: BoxShape.circle),
                      alignment: Alignment.center,
                      child: const WIconView(WIcon.close, size: 16, color: WColor.white, weight: semibold),
                    ),
                  ),
                  const SizedBox(width: 10),
                  WText(offers.length > 1 ? store.t('New jobs', 'नए काम', 'కొత్త పనులు') : store.t('New job', 'नया काम', 'కొత్త పని'), WType.screen, color: WColor.white, size: 23),
                  if (offers.length > 1) ...[
                    const SizedBox(width: 10),
                    Container(
                      height: 26,
                      padding: const EdgeInsets.symmetric(horizontal: 10),
                      decoration: const ShapeDecoration(color: WColor.white, shape: StadiumBorder()),
                      alignment: Alignment.center,
                      child: WText('1 / ${offers.length}', WType.label, color: WColor.primaryStrong),
                    ),
                  ],
                  const Spacer(),
                  // Small "Go offline": stops new jobs and closes the alert.
                  Pressable(
                    onTap: _goOffline,
                    child: Container(
                      height: 34,
                      padding: const EdgeInsets.symmetric(horizontal: 12),
                      decoration: ShapeDecoration(color: Colors.white.withValues(alpha: 0.16), shape: StadiumBorder(side: BorderSide(color: Colors.white.withValues(alpha: 0.35)))),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          const WIconView(WIcon.power, size: 13, color: WColor.white, weight: semibold),
                          const SizedBox(width: 5),
                          WText(store.t('Go offline', 'ऑफ़लाइन', 'ఆఫ్‌లైన్'), WType.label, color: WColor.white),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            // Cards scroll on short screens so Reject and Accept always stay in view.
            Expanded(
              child: SingleChildScrollView(
                padding: const EdgeInsets.only(top: 22, bottom: 12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Stack(
                      clipBehavior: Clip.none,
                      children: [
                        for (var i = shown.length - 1; i >= 0; i--)
                          i == 0
                              ? KeyedSubtree(key: ValueKey(shown[i].job.id), child: _card(shown[i], i))
                              : Positioned(key: ValueKey(shown[i].job.id), left: 0, right: 0, top: 0, child: _card(shown[i], i)),
                        if (newPill)
                          Positioned(
                            top: -16,
                            left: 0,
                            right: 0,
                            child: Center(
                              child: FadeIn(
                                child: Container(
                                  height: 32,
                                  padding: const EdgeInsets.symmetric(horizontal: 14),
                                  decoration: const ShapeDecoration(
                                    color: WColor.white,
                                    shape: StadiumBorder(),
                                    shadows: [BoxShadow(color: Color(0x26000000), blurRadius: 8, offset: Offset(0, 3))],
                                  ),
                                  alignment: Alignment.center,
                                  child: WText(store.t('+1 new job', '+1 नया काम', '+1 కొత్త పని'), WType.label, color: WColor.primaryStrong),
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                    if (offers.length > 1)
                      Padding(
                        padding: EdgeInsets.only(top: (offers.length.clamp(1, 3) - 1) * 12.0 + 18),
                        child: kIsWeb
                            // Web: a button instead of the swipe (same result as Reject: this card goes to the back).
                            ? Center(
                                child: Pressable(
                                  onTap: _reject,
                                  child: Container(
                                    height: 36,
                                    padding: const EdgeInsets.symmetric(horizontal: 14),
                                    decoration: const ShapeDecoration(color: Colors.white24, shape: StadiumBorder()),
                                    child: Row(
                                      mainAxisSize: MainAxisSize.min,
                                      children: [
                                        WText(store.t('See next job', 'अगला काम देखें', 'తదుపరి పని చూడండి'), WType.label, color: WColor.white, size: 14),
                                        const SizedBox(width: 6),
                                        const WIconView(WIcon.arrowRight, size: 14, color: WColor.white, weight: semibold),
                                      ],
                                    ),
                                  ),
                                ),
                              )
                            : Row(
                                mainAxisAlignment: MainAxisAlignment.center,
                                children: [
                                  const WIconView(WIcon.swipe, size: 14, color: Colors.white70),
                                  const SizedBox(width: 6),
                                  WText(
                                    store.t('Swipe to see the next job', 'अगला काम देखने के लिए स्वाइप करें', 'తదుపరి పని చూడటానికి స్వైప్ చేయండి'),
                                    WType.caption,
                                    color: Colors.white70,
                                  ),
                                ],
                              ),
                      ),
                  ],
                ),
              ),
            ),
            if (acceptedHere > 0)
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    const WIconView(WIcon.checkCircle, size: 16, color: WColor.white),
                    const SizedBox(width: 8),
                    WText(store.t('$acceptedHere accepted · on your Home', '$acceptedHere स्वीकार · होम पर', '$acceptedHere అంగీకరించారు · హోమ్‌లో'), WType.label, color: WColor.white),
                  ],
                ),
              ),
            const Padding(padding: EdgeInsets.only(bottom: 12), child: WorkAreaChip(onDark: true)),
            // Reject on the left, Accept (primary) on the right.
            Row(
              children: [
                SizedBox(
                  width: 150,
                  child: Pressable(
                    enabled: offers.isNotEmpty && !claiming,
                    onTap: _reject,
                    child: Container(
                      height: 72,
                      decoration: ShapeDecoration(
                        shape: StadiumBorder(side: BorderSide(color: Colors.white.withValues(alpha: 0.85), width: 2)),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          const WIconView(WIcon.close, size: 18, color: WColor.white, weight: semibold),
                          const SizedBox(width: 8),
                          WText(store.t('Reject', 'मना करें', 'తిరస్కరించు'), WType.section, color: WColor.white, weight: semibold),
                        ],
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: WButton(store.t('Accept', 'स्वीकार करें', 'అంగీకరించండి'), icon: WIcon.check, kind: ButtonKind.success, size: ButtonSize.accept, loading: claiming, enabled: offers.isNotEmpty && !_topMissed && !claiming && (offers.first.job.visitTerms?.hasConfirmedPay ?? true), onTap: _accept),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// Diagonal "Opportunity missed" band across a timed-out job card.
class _MissedBand extends StatelessWidget {
  const _MissedBand({required this.text});
  final String text;
  @override
  Widget build(BuildContext context) => IgnorePointer(
    child: ClipRRect(
      borderRadius: BorderRadius.circular(22),
      child: LayoutBuilder(
        builder: (c, box) {
          final w = box.maxWidth, h = box.maxHeight;
          return OverflowBox(
            maxWidth: double.infinity,
            child: Center(
              child: Transform.rotate(
                angle: -atan2(h, w),
                child: Container(
                  width: sqrt(w * w + h * h) + 40,
                  height: 44,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(color: WColor.destructive.withValues(alpha: 0.92), boxShadow: const [BoxShadow(color: Color(0x26000000), blurRadius: 6, offset: Offset(0, 2))]),
                  child: WText(text.toUpperCase(), WType.label, color: WColor.white, weight: bold, letterSpacing: 1.2),
                ),
              ),
            ),
          );
        },
      ),
    ),
  );
}

// MARK: W23 Job went to someone else

class JobMissedScreen extends StatelessWidget {
  const JobMissedScreen({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    return WScreen(
      gutter: WSpace.gutterCaptain,
      scrolls: false,
      children: [
        Expanded(
          child: WFullState(
            icon: WIcon.clock,
            tone: Tone.mute,
            captain: true,
            title: store.isLive&&store.lastOfferOutcome!='taken'
                ? store.lastOfferOutcome=='cancelled'?store.t('Booking cancelled','बुकिंग रद्द हुई','బుకింగ్ రద్దయింది'):store.t('Offer expired','ऑफ़र का समय ख़त्म','ఆఫర్ గడువు ముగిసింది')
                : store.t('Job went to someone else', 'काम किसी और को मिल गया', 'పని వేరొకరికి వెళ్ళింది'),
            message: store.isLive&&store.lastOfferOutcome=='cancelled'
                ? store.t('This booking is no longer available. Stay Online for new offers.','यह बुकिंग अब उपलब्ध नहीं है। नए ऑफ़र के लिए ऑनलाइन रहें।','ఈ బుకింగ్ అందుబాటులో లేదు. కొత్త ఆఫర్ల కోసం ఆన్‌లైన్‌లో ఉండండి.')
                : store.isLive&&store.lastOfferOutcome=='taken'?store.t('Another Captain accepted first. Stay Online for the next offer.','दूसरे कैप्टन ने पहले स्वीकार किया। अगले ऑफ़र के लिए ऑनलाइन रहें।','మరొక కెప్టెన్ ముందుగా అంగీకరించారు. తదుపరి ఆఫర్ కోసం ఆన్‌లైన్‌లో ఉండండి.'):store.t(
              'Time ran out. Keep the app open. Next job comes soon.',
              'समय ख़त्म हो गया। ऐप खुला रखें। अगला काम जल्दी आएगा।',
              'సమయం ముగిసింది. యాప్ తెరిచి ఉంచండి. త్వరలో పని వస్తుంది.',
            ),
            primary: store.t('Back to home', 'होम पर वापस', 'హోమ్‌కి తిరిగి'),
            onPrimary: context.router.home,
          ),
        ),
      ],
    );
  }
}

// MARK: W25 Today's jobs

class JobsTab extends StatelessWidget {
  const JobsTab({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    Widget status(JobStatus s) => switch (s) {
      JobStatus.now => WBadge(store.t('Now', 'अभी', 'ఇప్పుడు'), tone: Tone.info, icon: WIcon.drop),
      JobStatus.next => WBadge(store.t('Next', 'अगला', 'తదుపరి'), tone: Tone.info, icon: WIcon.check),
      JobStatus.done => WBadge(store.t('Done', 'पूरा', 'పూర్తి'), tone: Tone.ok, icon: WIcon.sparkle),
    };
    return ColoredBox(
      color: WColor.canvas,
      child: ListView(
        padding: EdgeInsets.fromLTRB(WSpace.gutterCaptain, MediaQuery.paddingOf(context).top, WSpace.gutterCaptain, 20),
        children: [
          // v2 (13 Nov, Aman): one way in to open jobs (incl. missed ones), then Today's jobs.
          if (store.v2Features) ...[const SizedBox(height: 22), const FindJobsBanner()],
          WTitle(store.t('Today’s jobs', 'आज के काम', 'ఈరోజు పనులు'), top: 22, bottom: 16),
          // v2 (handoff, preview): an open "vehicle not found" report and an accepted
          // recurring assignment sit above the day's jobs.
          if (store.v2Features && store.recoveryStarted) RecoveryCaseCard(repository: store.recovery, captain: true, onOpen: () => router.go(N.recovery)),
          // v2 (13 Nov): every accepted monthly job, gold like a golden ticket.
          if (store.v2Features && store.recurringAccepted) ...[
            Pressable(
              label: 'Recurring assignments',
              onTap: () => router.go(N.recurringList),
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
                decoration: BoxDecoration(gradient: const LinearGradient(colors: [Color(0xFFFFF8E6), Color(0xFFFFE7A6)]), borderRadius: BorderRadius.circular(16), border: Border.all(color: goldBorder)),
                child: Row(children: [
                  const WIconView(WIcon.calendar, size: 20, color: gold),
                  const SizedBox(width: 10),
                  Expanded(child: WText(store.t('Recurring assignments', 'नियमित काम', 'క్రమమైన పనులు'), WType.title)),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
                    decoration: BoxDecoration(color: gold, borderRadius: BorderRadius.circular(12)),
                    child: WText('${store.myAssignments.length}', WType.label, color: WColor.white),
                  ),
                  const SizedBox(width: 8),
                  const WIconView(WIcon.chevron, size: 13, color: goldDeep),
                ]),
              ),
            ),
            const SizedBox(height: 14),
          ],
          if (!store.signedUp && !store.isLive) ...[
            GuestNotice(
              store.t(
                'This is an example day. Your real jobs show here once you start.',
                'यह एक उदाहरण दिन है। शुरू करने के बाद आपके असली काम यहाँ दिखेंगे।',
                'ఇది ఒక ఉదాహరణ రోజు. మొదలుపెట్టాక మీ నిజమైన పనులు ఇక్కడ కనిపిస్తాయి.',
              ),
            ),
            const SizedBox(height: 12),
          ],
          for (final j in store.todayJobs..sort((a, b) => _minutes(a.time).compareTo(_minutes(b.time)))) ...[
            _JobTint(
              recurring: j.extras.monthly,
              onTap: () {
                if (j.status == JobStatus.now && !j.cancelled && store.signedUp) {if(store.isLive){store.resumeWork(router,orderId:j.id);}else{router.go(N.goToVehicle);}}
              },
              child: Row(
                children: [
                  SizedBox(width: 46, child: WText(j.time, WType.title, size: 17, mono: true)),
                  const SizedBox(width: 14),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        WPlate(j.plate),
                        const SizedBox(height: 6),
                        WText(j.society, WType.title, size: 16),
                        const SizedBox(height: 6),
                        WText(j.spot, WType.caption),
                        const SizedBox(height: 6),
                        Wrap(spacing: 6, runSpacing: 6, crossAxisAlignment: WrapCrossAlignment.center, children: [
                          if (j.cancelled) WBadge(store.t('Cancelled', 'रद्द', 'రద్దు'), tone: Tone.mute, icon: WIcon.close) else status(j.status),
                          if (j.flexible && !j.cancelled) _FlexTag(),
                          if (store.v2Features) j.extras.monthly ? const RecurringTag() : const OneTimeTag(),
                        ]),
                      ],
                    ),
                  ),
                  if (!context.store.payrollCaptain) WText(Fmt.rupees(j.pay), WType.section, weight: semibold, mono: true),
                ],
              ),
            ),
            const SizedBox(height: 12),
          ],
          // Later days: listed here only, and move to Home's plan when their day starts.
          if (store.laterJobs.isNotEmpty) ...[
            WTitle(store.t('Coming up', 'आने वाले', 'రాబోయేవి'), top: 14, bottom: 12),
            for (final j in store.laterJobs) ...[
              _JobTint(
                recurring: j.extras.monthly,
                child: Row(
                  children: [
                    SizedBox(
                      width: 84,
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        WText(j.day == 1 ? store.t('Tomorrow', 'कल', 'రేపు') : Fmt.day(addDays(DateTime.now(), j.day)), WType.small, weight: semibold, color: WColor.primaryStrong),
                        WText(j.flexible ? store.t('Any time', 'कभी भी', 'ఎప్పుడైనా') : j.whenLabel, WType.caption, color: WColor.heading),
                      ]),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        WPlate(j.plate),
                        const SizedBox(height: 6),
                        WText(j.society, WType.title, size: 16),
                        const SizedBox(height: 4),
                        WText(j.spot, WType.caption),
                        if (store.v2Features) ...[const SizedBox(height: 6), j.extras.monthly ? const RecurringTag() : const OneTimeTag()],
                      ]),
                    ),
                    if (!context.store.payrollCaptain) WText(Fmt.rupees(j.pay), WType.section, weight: semibold, mono: true),
                  ],
                ),
              ),
              const SizedBox(height: 12),
            ],
          ],
        ],
      ),
    );
  }
}

// MARK: W26 Go to vehicle

class GoToVehicleScreen extends StatefulWidget {
  const GoToVehicleScreen({super.key});
  @override
  State<GoToVehicleScreen> createState() => _GoToVehicleScreenState();
}

class _GoToVehicleScreenState extends State<GoToVehicleScreen> {
  @override
  void initState() {
    super.initState();
    // Demo: "I don't show up" switch in Screens runs late → slot over → cancelled.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final store = context.store, router = context.router;
      if (!store.noShowDemo) return;
      store.startNoShowDemo(() {
        if (router.isAt(N.goToVehicle)) router.replace(const [R(N.noShowCancelled)]);
      });
    });
  }

  Widget _place(WIcon icon, String big, String small) => Expanded(
    child: Container(
      constraints: const BoxConstraints(minHeight: 104),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(color: WColor.primaryTint, borderRadius: BorderRadius.circular(14)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          WIconView(icon, size: 20, color: WColor.primaryStrong),
          const SizedBox(height: 4),
          WText(big, WType.section, weight: semibold, maxLines: 2),
          const SizedBox(height: 4),
          WText(small, WType.caption, color: WColor.heading),
        ],
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    final j = store.current;
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: WAppBar(
        title: store.t('Go to vehicle', 'गाड़ी तक जाएं', 'వాహనం దగ్గరికి వెళ్ళండి'),
        subtitle: '${store.t('Reach by', 'पहुँचें', 'చేరుకోండి')} ${j.reachBy}',
        onLeading: router.home,
        onTrailing: () => router.go(N.help),
        padding: const EdgeInsets.fromLTRB(4, 4, 4, 0),
      ),
      footer: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          WFooter(
            child: WButton(
              store.t('I’m at the vehicle', 'मैं गाड़ी के पास हूँ', 'నేను వాహనం దగ్గర ఉన్నాను'),
              size: ButtonSize.captain,
              onTap: () async {
                if (store.isLive) {
                  if (!await confirmEarlyStart(context, store.current.id) || !context.mounted) return;
                  // Arrival is saved on the server; then the before photos.
                  if (!store.currentArrived) {
                    try {
                      await store.liveProgress('arrived');
                    } catch (_) {
                      return;
                    }
                  }
                  store.captainArrived();
                  try{await store.refreshJob(store.current.id);}catch(_){return;}
                  if(context.mounted)store.resumeWork(router,orderId:store.current.id);
                  return;
                }
                store.captainArrived();
                store.resetJob();
                store.set(() => store.ownerNoteHeard = false);
                // The owner's voice note plays first (must listen once).
                router.go(N.ownerNote);
              },
            ),
          ),
          Container(
            color: WColor.white,
            padding: const EdgeInsets.fromLTRB(WSpace.gutterCaptain, 0, WSpace.gutterCaptain, 8),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                WLink(store.t('Can’t get in', 'अंदर नहीं जा पा रहे', 'లోపలికి వెళ్ళలేకపోతున్నాను'), onTap: () => router.go(N.gateProblem)),
                WLink(store.t('Can’t find vehicle', 'गाड़ी नहीं मिल रही', 'వాహనం కనబడట్లేదు'), onTap: () => router.go(N.cantFind)),
              ],
            ),
          ),
          // OP-PAYROLL: a payroll Captain can hand back a job before arriving.
          if (store.payrollCaptain && store.feature('cantDoButton', marketplace: false) && store.liveOrders[store.current.id]?['arrivedAt'] == null && CaptainStore.isTeamJob(store.liveOrders[store.current.id] ?? const {}))
            Container(
              color: WColor.white,
              padding: const EdgeInsets.fromLTRB(WSpace.gutterCaptain, 0, WSpace.gutterCaptain, 8),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [CantDoJobLink(orderId: store.current.id)],
            ),
          ),
        ],
      ),
      children: [
        if (store.slotEnded)
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: WBanner(
              tone: Tone.error,
              icon: WIcon.warning,
              title: store.t('Slot is over.', 'समय खत्म।', 'సమయం ముగిసింది.'),
              text: store.latePenalties ? store.t(
                'Tap I’m at the vehicle now, or tell us in Help. Otherwise the job is cancelled and a penalty applies.',
                'अभी ‘मैं गाड़ी के पास हूँ’ दबाएं या मदद में बताएं। नहीं तो काम रद्द होगा और जुर्माना लगेगा।',
                'ఇప్పుడే ‘నేను వాహనం దగ్గర ఉన్నాను’ నొక్కండి లేదా సహాయంలో చెప్పండి. లేదంటే పని రద్దు, జరిమానా.',
              ) : store.t('Tap I’m at the vehicle now and finish it today, or tell us in Help.', 'अभी ‘मैं गाड़ी के पास हूँ’ दबाएं और आज ही पूरा करें, या मदद में बताएं।', 'ఇప్పుడే ‘నేను వాహనం దగ్గర ఉన్నాను’ నొక్కి ఈరోజే పూర్తి చేయండి, లేదా సహాయంలో చెప్పండి.'),
              actionTitle: store.t('Get help', 'मदद लें', 'సహాయం పొందండి'),
              onAction: () => router.push(const R(N.helpFlow, topic: HelpTopic.job)),
            ),
          )
        else if (store.jobLate)
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: WBanner(
              tone: Tone.wait,
              icon: WIcon.clock,
              title: store.t('You’re late.', 'आप लेट हैं।', 'మీరు ఆలస్యం.'),
              text: store.latePenalties ? store.t('Reach now. −₹1 for every late minute.', 'अभी पहुँचें। हर लेट मिनट पर −₹1।', 'ఇప్పుడే చేరుకోండి. ప్రతి ఆలస్య నిమిషానికి −₹1.') : store.t('Reach now and finish it today.', 'अभी पहुँचें और आज ही पूरा करें।', 'ఇప్పుడే చేరుకుని ఈరోజే పూర్తి చేయండి.'),
            ),
          ),
        const SizedBox(height: 10),
        WCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              // Address + plate on the left, the owner's vehicle photo on the right.
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            const Padding(
                              padding: EdgeInsets.only(top: 2),
                              child: WIconView(WIcon.location, size: 17, color: WColor.primaryStrong),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  WText(j.society, WType.title, size: 18),
                                  const SizedBox(height: 3),
                                  WText(j.fullAddress, WType.caption, size: 13.5),
                                  if (j.typedAddress) ...[
                                    const SizedBox(height: 8),
                                    Wrap(spacing: 10, crossAxisAlignment: WrapCrossAlignment.center, children: [
                                      _NewAddressTag(),
                                      WLink(store.t('Get directions', 'रास्ता देखें', 'దారి చూడండి'), k: WType.caption, minHeight: 32, onTap: store.openDirections),
                                    ]),
                                  ],
                                ],
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 12),
                        WPlate(j.plate),
                      ],
                    ),
                  ),
                  const SizedBox(width: 12),
                  Pressable(
                    label: store.t('Vehicle photos', 'गाड़ी की फ़ोटो', 'వాహనం ఫోటోలు'),
                    onTap: () => Navigator.of(context).push(
                      PageRouteBuilder(
                        opaque: true,
                        pageBuilder: (c, a, b) => CaptainScope(
                          store: store,
                          router: router,
                          child: VehiclePhotosViewer(isBike: j.isBike, plate: j.plate),
                        ),
                        transitionsBuilder: (c, a, b, child) => FadeTransition(opacity: a, child: child),
                      ),
                    ),
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(14),
                      child: SizedBox(
                        width: 112,
                        height: 132,
                        child: Stack(
                          children: [
                            Positioned.fill(child: VehiclePhotoView(side: 0, isBike: j.isBike, compact: true)),
                            Positioned(
                              bottom: 8,
                              left: 0,
                              right: 0,
                              child: Center(
                                child: Container(
                                  height: 22,
                                  padding: const EdgeInsets.symmetric(horizontal: 8),
                                  decoration: const ShapeDecoration(color: Color(0x8C000000), shape: StadiumBorder()),
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      WIconView(WIcon.photos, size: 10, color: WColor.white, weight: semibold),
                                      SizedBox(width: 4),
                                      WText(store.isLive?'${(store.liveOrder(j.id)?['customerPhotos'] as Map? ?? {}).length}':'4', WType.small, size: 11, weight: semibold, color: WColor.white),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                            Positioned(
                              top: 6,
                              right: 6,
                              child: Container(
                                width: 24,
                                height: 24,
                                decoration: const BoxDecoration(color: Color(0x73000000), shape: BoxShape.circle),
                                alignment: Alignment.center,
                                child: const WIconView(WIcon.expand, size: 10, color: WColor.white, weight: bold),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 14),
              BookingChip(job: j),
              const SizedBox(height: 14),
              Row(
                children: [
                  _place(WIcon.building, j.tower, store.t('Building', 'बिल्डिंग', 'భవనం')),
                  const SizedBox(width: 8),
                  _place(WIcon.layers, j.floor, store.t('Floor', 'फ्लोर', 'ఫ్లోర్')),
                  const SizedBox(width: 8),
                  _place(WIcon.parking, j.slot.isEmpty ? '—' : j.slot, store.t('Slot', 'स्लॉट', 'స్లాట్')),
                ],
              ),
            ],
          ),
        ),
        const SizedBox(height: 14),
        Pressable(
          onTap: () => router.go(N.gateProblem),
          child: Container(
            padding: const EdgeInsets.all(14),
            decoration: outlinedDecoration(radius: 16),
            child: Row(
              children: [
                const WIconView(WIcon.door, size: 22),
                const SizedBox(width: 12),
                Expanded(child: WText(store.t('Gate pass', 'गेट पास', 'గేట్ పాస్'), WType.title)),
                WBadge(store.isLive&&store.liveOrder(j.id)?['entryPass']?['status']!='received'?'Pending':store.t('Ready', 'तैयार', 'సిద్ధం'), tone:store.isLive&&store.liveOrder(j.id)?['entryPass']?['status']!='received'?Tone.wait:Tone.ok, icon:store.isLive&&store.liveOrder(j.id)?['entryPass']?['status']!='received'?WIcon.clock:WIcon.check),
                const SizedBox(width: 12),
                const WIconView(WIcon.chevron, size: 12, color: WColor.secondary),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

// MARK: W27 Can't get in

class GateProblemScreen extends StatelessWidget {
  const GateProblemScreen({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: WHeader(title: store.t('Can’t get in', 'अंदर नहीं जा पा रहे', 'లోపలికి వెళ్ళలేకపోతున్నాను')),
      footer: WFooter(
        child: WButton(store.t('Call owner', 'मालिक को कॉल करें', 'యజమానికి కాల్ చేయండి'), icon: WIcon.phone, size: ButtonSize.captain, onTap: () => Support.call()),
      ),
      children: [
        const SizedBox(height: 30),
        const Center(child: WStateCircle(WIcon.door, tone: Tone.wait, size: 112)),
        const SizedBox(height: 12),
        WText(store.isLive&&store.liveOrder(store.current.id)?['entryPass']?['status']!='received'?'Waiting for the gate pass':store.t('Show this at the gate', 'यह गेट पर दिखाएं', 'ఇది గేట్ వద్ద చూపించండి'), WType.section, weight: semibold, size: 23, align: TextAlign.center),
        const SizedBox(height: 12),
        WBody(store.t('Owner’s MyGate pass for today.', 'आज के लिए मालिक का MyGate पास।', 'ఈరోజు కోసం యజమాని MyGate పాస్.'), center: true),
        const SizedBox(height: 26),
        // v2 CU-LIVE: show the customer's uploaded gate pass when there is one.
        if (store.isLive && store.liveOrder(store.current.id)?['entryPass']?['path'] is String)
          DesignPhoto(path: store.liveOrder(store.current.id)!['entryPass']['path'] as String, height: 320, icon: WIcon.door, radius: 12)
        else
        Container(
          height: 196,
          decoration: BoxDecoration(
            color: WColor.photo,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: WColor.border),
          ),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const WIconView(WIcon.image, size: 32, color: WColor.secondary),
              const SizedBox(height: 10),
              WText(store.isLive&&store.liveOrder(store.current.id)?['entryPass']?['status']!='received'?'No gate pass received yet.':'MyGate pass · ${store.current.owner}, ${store.current.tower}', WType.caption),
            ],
          ),
        ),
      ],
    );
  }
}

// MARK: W28 Can't find vehicle

class CantFindScreen extends StatelessWidget {
  const CantFindScreen({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store;
    Widget option(WIcon icon, String title, String reason) => Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Pressable(
        onTap: () async {
          if(store.isLive){try{await store.liveVehicleHelp(reason);if(context.mounted)context.router.pop();}catch(_){}return;}
          context.router.go(N.ownerCancelled);
        },
        child: Container(
          height: 84,
          padding: const EdgeInsets.symmetric(horizontal: 16),
          decoration: outlinedDecoration(radius: 16),
          child: Row(
            children: [
              WIconBox(icon, size: 52),
              const SizedBox(width: 16),
              Expanded(child: WText(title, WType.value, size: 18)),
            ],
          ),
        ),
      ),
    );
    return WScreen(
      gutter: WSpace.gutterCaptain,
      header: WHeader(title: store.t('Can’t find vehicle', 'गाड़ी नहीं मिल रही', 'వాహనం కనబడట్లేదు')),
      footer: WFooter(
        child: WButton(store.t('Call owner', 'मालिक को कॉल करें', 'యజమానికి కాల్ చేయండి'), icon: WIcon.phone, size: ButtonSize.captain, onTap: () => Support.call()),
      ),
      children: [
        WTitle(store.t('What do you see?', 'आपको क्या दिख रहा है?', 'మీకు ఏం కనిపిస్తోంది?'), top: 10, bottom: 16),
        option(WIcon.parking, store.t('Slot is empty', 'स्लॉट खाली है', 'స్లాట్ ఖాళీగా ఉంది'), 'empty'),
        option(WIcon.car, store.t('Different car in slot', 'स्लॉट में दूसरी गाड़ी है', 'స్లాట్‌లో వేరే కారు ఉంది'), 'differentVehicle'),
        option(WIcon.layers, store.t('Can’t find the floor', 'फ्लोर नहीं मिल रहा', 'ఫ్లోర్ కనబడట్లేదు'), 'floor'),
        Padding(
          padding: const EdgeInsets.only(top: 4),
          child: WText(
            store.t(
              'We tell the owner and wait 10 minutes. You still get ₹[WAIT FEE] if the car isn’t there.',
              'हम मालिक को बताएंगे और 10 मिनट रुकेंगे। गाड़ी न मिले तो भी आपको ₹[WAIT FEE] मिलेंगे।',
              'మేము యజమానికి చెప్పి 10 నిమిషాలు ఆగుతాము. కారు లేకపోయినా మీకు ₹[WAIT FEE] వస్తుంది.',
            ),
            WType.caption,
          ),
        ),
      ],
    );
  }
}

// MARK: W29 Owner cancelled

class OwnerCancelledScreen extends StatefulWidget {
  const OwnerCancelledScreen({super.key});
  @override
  State<OwnerCancelledScreen> createState() => _OwnerCancelledScreenState();
}

class _OwnerCancelledScreenState extends State<OwnerCancelledScreen> {
  @override
  void initState() {
    super.initState();
    // The owner cancelled while the captain was on the way: struck through in the plan, trip paid.
    WidgetsBinding.instance.addPostFrameCallback((_) { if(!context.store.isLive)context.store.ownerCancels(context.store.current.id, trip: true); });
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store;
    return WScreen(
      gutter: WSpace.gutterCaptain,
      scrolls: false,
      children: [
        Expanded(
          child: WFullState(
            icon: WIcon.close,
            tone: Tone.mute,
            captain: true,
            title: store.t('Owner cancelled this job', 'मालिक ने यह काम रद्द किया', 'యజమాని ఈ పని రద్దు చేశారు'),
            message: store.t(
              'You were on the way, so you get ₹[CANCELLATION FEE] for the trip.',
              'आप रास्ते में थे, इसलिए आपको सफ़र के ₹[CANCELLATION FEE] मिलेंगे।',
              'మీరు దారిలో ఉన్నారు, కాబట్టి ప్రయాణానికి ₹[CANCELLATION FEE] వస్తుంది.',
            ),
            primary: store.t('Back to jobs', 'कामों पर वापस', 'పనులకు తిరిగి'),
            onPrimary: () {
              context.router.home();
              context.router.tab = 1;
            },
          ),
        ),
      ],
    );
  }
}


/// Small tag for "any time" jobs the app placed in the plan.
class _FlexTag extends StatelessWidget {
  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
    decoration: BoxDecoration(color: WColor.successTint, borderRadius: BorderRadius.circular(6)),
    child: Row(mainAxisSize: MainAxisSize.min, children: [
      const WIconView(WIcon.clock, size: 11, color: WColor.onSuccess),
      const SizedBox(width: 4),
      WText(context.store.t('Flexible', 'लचीला', 'వీలుగా'), WType.small, color: WColor.onSuccess, weight: semibold, size: 12),
    ]),
  );
}

/// The owner typed this address themselves.
class _NewAddressTag extends StatelessWidget {
  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
    decoration: BoxDecoration(color: WColor.waitTint, borderRadius: BorderRadius.circular(6)),
    child: Row(mainAxisSize: MainAxisSize.min, children: [
      const WIconView(WIcon.edit, size: 12, color: WColor.wait),
      const SizedBox(width: 4),
      WText(context.store.t('New address', 'नया पता', 'కొత్త చిరునామా'), WType.small, color: WColor.wait, weight: semibold, size: 12.5),
    ]),
  );
}


/// Home's "Jobs from" chip, where the first-time work profile lands.
final GlobalKey workAreaChipKey = GlobalKey();

/// First-time work profile closing: the questionnaire screen shrinks into Home's
/// "Jobs from · Change" chip (where it can be changed later), the chip glows, then Home goes on
/// (under-review pop-up or online). Call it from the last question, just before going Home.
void playWorkProfileLanding(BuildContext context) {
  final store = context.store;
  final overlay = Overlay.of(context);
  final box = overlay.context.findRenderObject() as RenderBox?;
  if (box == null || !box.hasSize) return;
  Rect? target() {
    final chip = workAreaChipKey.currentContext?.findRenderObject() as RenderBox?;
    if (chip == null || !chip.attached || !chip.hasSize) return null;
    return chip.localToGlobal(Offset.zero, ancestor: box) & chip.size;
  }

  store.set(() => store.workSetupLanding = true);
  late final OverlayEntry entry;
  entry = OverlayEntry(
    builder: (_) => _ProfileShrink(
      size: box.size,
      target: target,
      title: store.t('Your work profile', 'आपकी काम की प्रोफ़ाइल', 'మీ పని ప్రొఫైల్'),
      rows: [
        (WIcon.location, store.t('Jobs from', 'काम', 'పనులు'), store.workSummary),
        (WIcon.clock, store.t('When', 'कब', 'ఎప్పుడు'), store.workSlotsLabel),
      ],
      note: store.t('Saved. Change it any time from Home.', 'सेव हुआ। होम से कभी भी बदलें।', 'సేవ్ అయింది. హోమ్ నుండి ఎప్పుడైనా మార్చండి.'),
      onDone: () {
        entry.remove();
        store.set(() {
          store.workSetupLanding = false;
          store.chipGlow = true;
        });
        Future<void>.delayed(const Duration(milliseconds: 1500), () => store.set(() => store.chipGlow = false));
      },
    ),
  );
  overlay.insert(entry);
}

class _ProfileShrink extends StatefulWidget {
  const _ProfileShrink({required this.size, required this.target, required this.title, required this.rows, required this.note, required this.onDone});
  final Size size;
  final Rect? Function() target;
  final String title, note;
  final List<(WIcon, String, String)> rows;
  final VoidCallback onDone;
  @override
  State<_ProfileShrink> createState() => _ProfileShrinkState();
}

class _ProfileShrinkState extends State<_ProfileShrink> with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(vsync: this, duration: const Duration(milliseconds: 1500))
    ..forward().whenComplete(widget.onDone);
  Rect? _end;

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
        animation: _c,
        builder: (context, _) {
          final t = _c.value;
          final start = Offset.zero & widget.size;
          // Hold the finished questionnaire for a moment, then shrink into the chip.
          final shrink = Curves.easeInOutCubic.transform(((t - 0.3) / 0.7).clamp(0.0, 1.0));
          final content = 1 - ((t - 0.3) / 0.2).clamp(0.0, 1.0);
          if (t > 0.25) _end ??= widget.target();
          final end = _end ?? Rect.fromLTWH(WSpace.gutterCaptain, MediaQuery.paddingOf(context).top + 70, widget.size.width - 2 * WSpace.gutterCaptain, 44);
          final rect = Rect.lerp(start, end, shrink)!;
          final radius = (end.height / 2) * shrink;
          final pad = MediaQuery.paddingOf(context);
          return Stack(children: [
            Positioned.fill(child: IgnorePointer(child: ColoredBox(color: WColor.scrim.withValues(alpha: WColor.scrim.a * (1 - shrink) * (shrink > 0 ? 1 : 0))))),
            Positioned.fromRect(
              rect: rect,
              child: Container(
                clipBehavior: Clip.antiAlias,
                decoration: BoxDecoration(
                  color: Color.lerp(WColor.canvas, WColor.white, shrink),
                  borderRadius: BorderRadius.circular(radius),
                  border: shrink > 0 ? Border.all(color: Color.lerp(WColor.primary, WColor.border, shrink)!, width: 1 + shrink) : null,
                ),
                child: Opacity(
                  opacity: content,
                  child: OverflowBox(
                    alignment: Alignment.topCenter,
                    minWidth: widget.size.width,
                    maxWidth: widget.size.width,
                    minHeight: widget.size.height,
                    maxHeight: widget.size.height,
                    child: Padding(
                      padding: EdgeInsets.fromLTRB(WSpace.gutterCaptain + 4, pad.top + 90, WSpace.gutterCaptain + 4, 0),
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        const WIconBox(WIcon.check, size: 56, tone: Tone.ok, radius: 28),
                        const SizedBox(height: 16),
                        WText(widget.title, WType.section, weight: semibold, size: 24),
                        const SizedBox(height: 22),
                        for (final (icon, label, value) in widget.rows) ...[
                          Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                            WIconView(icon, size: 20, color: WColor.primaryStrong),
                            const SizedBox(width: 14),
                            Expanded(
                              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                                WText(label, WType.caption),
                                const SizedBox(height: 2),
                                WText(value, WType.title, size: 18),
                              ]),
                            ),
                          ]),
                          const SizedBox(height: 18),
                        ],
                        WText(widget.note, WType.caption, color: WColor.secondary),
                      ]),
                    ),
                  ),
                ),
              ),
            ),
          ]);
        },
      );
}


// MARK: W03n Notifications – first open (v2 SH-NOTIFY)

class NotifyFirstScreen extends StatelessWidget {
  const NotifyFirstScreen({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    return WNotifyAsk(
      captain: true,
      status: store.pushStatus,
      title: store.t('Turn on job alerts', 'जॉब अलर्ट चालू करें', 'జాబ్ అలర్ట్‌లు ఆన్ చేయండి'),
      message: store.t('New jobs ring with a sound, even when the app is closed. Without alerts you will miss jobs.', 'नए काम की आवाज़ आएगी, ऐप बंद होने पर भी। अलर्ट के बिना काम छूट जाएंगे।', 'యాప్ మూసి ఉన్నా కొత్త పనులు శబ్దంతో వస్తాయి. అలర్ట్‌లు లేకపోతే పనులు మిస్ అవుతారు.'),
      deniedHelp: store.t('Notifications are off. In Settings, tap Notifications and turn on Allow Notifications.', 'नोटिफ़िकेशन बंद हैं। सेटिंग्स में Notifications पर टैप करें और Allow Notifications चालू करें।', 'నోటిఫికేషన్లు ఆఫ్‌లో ఉన్నాయి. సెట్టింగ్స్‌లో Notifications నొక్కి Allow Notifications ఆన్ చేయండి.'),
      turnOnLabel: store.t('Turn on alerts', 'अलर्ट चालू करें', 'అలర్ట్‌లు ఆన్ చేయండి'),
      openSettingsLabel: store.t('Open Settings', 'सेटिंग्स खोलें', 'సెట్టింగ్స్ తెరవండి'),
      notNowLabel: store.t('Not now', 'अभी नहीं', 'ఇప్పుడు కాదు'),
      onTurnOn: (denied) async {
        await store.answerNotificationsFirst(yes: true, denied: denied);
        router.pop();
      },
      onNotNow: () {
        store.answerNotificationsFirst(yes: false);
        router.pop();
      },
    );
  }
}

/// v2 (13 Nov): a Jobs-tab card, gold for recurring (monthly) visits.
class _JobTint extends StatelessWidget {
  const _JobTint({required this.recurring, required this.child, this.onTap});
  final bool recurring;
  final Widget child;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) => recurring
      ? Pressable(
          onTap: onTap,
          child: Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(gradient: const LinearGradient(colors: [Color(0xFFFFF8E6), Color(0xFFFFEDBE)], begin: Alignment.topLeft, end: Alignment.bottomRight), borderRadius: BorderRadius.circular(WRadius.card), border: Border.all(color: goldBorder)),
            child: child,
          ),
        )
      : WCard(onTap: onTap, child: child);
}

/// The job details shown on an offer: pay, distance, floor, time, place, plate and wash.
/// Used by the ringing job alert and by Find new jobs (13 Nov: same card, no timer).
class JobOfferDetails extends StatelessWidget {
  const JobOfferDetails({super.key, required this.job});
  final Job job;

  static Widget _fact(WIcon icon, String big, String small) => Expanded(
    child: Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(color: WColor.primaryTint, borderRadius: BorderRadius.circular(14)),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          WIconView(icon, size: 20, color: WColor.primaryStrong),
          const SizedBox(height: 4),
          WText(big, WType.section, weight: semibold, maxLines: 1),
          const SizedBox(height: 4),
          WText(small, WType.caption, color: WColor.heading),
        ],
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final store = context.store, j = job;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
          // v2 CP-OFFERS (handoff): the server's exact visit pay, when it sends one.
          if (j.visitTerms != null) VisitTermsCard(terms: j.visitTerms!, language: CaptainLanguage.values[store.lang.index], onListen: () => speakTerms(store, j.visitTerms!))
          else Row(
            children: [
              WIconBox(j.isBike ? WIcon.bike : WIcon.car, size: 72, radius: 16, iconSize: 32),
              const SizedBox(width: 16),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [WText(store.t('Your pay', 'आपकी कमाई', 'మీ సంపాదన'), WType.body), WText(Fmt.rupees(j.pay), WType.bigMoney, mono: true)],
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Row(
            children: [
              _fact(WIcon.location, j.distance, store.t('away', 'दूर', 'దూరం')),
              const SizedBox(width: 8),
              _fact(WIcon.layers, j.floor, store.t('Floor', 'फ्लोर', 'ఫ్లోర్')),
              const SizedBox(width: 8),
              _fact(
                WIcon.clock,
                j.flexible ? store.t('Any time', 'कभी भी', 'ఎప్పుడైనా') : j.whenLabel,
                [
                  if (j.day == 1) store.t('Tomorrow', 'कल', 'రేపు') else store.t('Today', 'आज', 'ఈరోజు'),
                  if (j.flexible) store.t('Flexible', 'लचीला', 'వీలుగా'),
                ].join(' · '),
              ),
            ],
          ),
          const SizedBox(height: 14),
          // Where the job is: society first, then the full address.
          Container(
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(color: WColor.canvas, borderRadius: BorderRadius.circular(14)),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Padding(
                  padding: EdgeInsets.only(top: 2),
                  child: WIconView(WIcon.location, size: 18, color: WColor.primaryStrong),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      WText(j.society, WType.title, size: 17.5),
                      const SizedBox(height: 3),
                      WText(j.fullAddress, WType.caption, size: 14),
                      if (j.typedAddress) ...[const SizedBox(height: 8), _NewAddressTag()],
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 14),
          Row(children: [WPlate(j.plate), const SizedBox(width: 10), Flexible(child: WText(j.type, WType.caption, maxLines: 1))]),
          const SizedBox(height: 14),
          BookingChip(job: j),
      ],
    );
  }
}


/// 3 Dec 2026 (Aman): after the documents are sent, Home keeps saying so, with the
/// countdown, the whole time the Captain waits. Tapping Go online lights it up again
/// for a few seconds; tapping the card opens the details.
class ReviewStatusCard extends StatefulWidget {
  const ReviewStatusCard({super.key});
  @override
  State<ReviewStatusCard> createState() => _ReviewStatusCardState();
}

class _ReviewStatusCardState extends State<ReviewStatusCard> {
  Timer? _tick, _glowOff;
  int _seen = -1;
  bool _glow = false;

  @override
  void initState() {
    super.initState();
    _tick = Timer.periodic(const Duration(seconds: 1), (_) { if (mounted) setState(() {}); });
  }

  @override
  void dispose() {
    _tick?.cancel();
    _glowOff?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store;
    if (_seen != store.reviewHighlight) {
      final first = _seen == -1;
      _seen = store.reviewHighlight;
      if (!first) {
        _glow = true;
        Device.buzz();
        _glowOff?.cancel();
        _glowOff = Timer(const Duration(milliseconds: 2600), () { if (mounted) setState(() => _glow = false); });
      }
    }
    final left = store.callUnlocksIn;
    final mmss = '${left.inMinutes.toString().padLeft(2, '0')}:${(left.inSeconds % 60).toString().padLeft(2, '0')}';
    return Pressable(
      label: 'Documents submitted, waiting for approval',
      onTap: () => showReviewNotice(context),
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 450),
        curve: Curves.easeOut,
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: _glow ? Tone.wait.background : WColor.white,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: _glow ? Tone.wait.bannerText : WColor.border, width: _glow ? 2 : 1),
          boxShadow: _glow ? [BoxShadow(color: Tone.wait.bannerText.withValues(alpha: 0.25), blurRadius: 18, spreadRadius: 1)] : const [],
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            const WIconBox(WIcon.check, size: 48, tone: Tone.ok),
            const SizedBox(width: 14),
            Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              WText(store.t('Documents submitted', 'दस्तावेज़ जमा हो गए', 'పత్రాలు సమర్పించబడ్డాయి'), WType.title, size: 17),
              const SizedBox(height: 3),
              WText(store.t('Waiting for approval from WashKrew. You’ll go online by yourself once approved.', 'WashKrew की मंज़ूरी का इंतज़ार है। मंज़ूरी मिलते ही आप अपने आप ऑनलाइन हो जाएंगे।', 'WashKrew ఆమోదం కోసం వేచి ఉన్నాం. ఆమోదం రాగానే మీరు ఆటోమేటిక్‌గా ఆన్‌లైన్ అవుతారు.'), WType.caption),
            ])),
          ]),
          const SizedBox(height: 12),
          Container(
            height: 48,
            padding: const EdgeInsets.symmetric(horizontal: 14),
            decoration: BoxDecoration(color: WColor.canvas, borderRadius: BorderRadius.circular(12)),
            child: Row(children: [
              const WIconView(WIcon.clock, size: 17, color: WColor.secondary),
              const SizedBox(width: 10),
              Expanded(child: WText(left > Duration.zero
                  ? store.t('Usually approved within', 'आमतौर पर मंज़ूरी', 'సాధారణంగా ఆమోదం')
                  : store.t('Taking longer than usual · tap to call us', 'सामान्य से ज़्यादा समय · कॉल के लिए दबाएं', 'సాధారణం కంటే ఎక్కువ సమయం · కాల్ కోసం నొక్కండి'), WType.caption, color: WColor.heading, size: 14.5)),
              if (left > Duration.zero) WText(mmss, WType.section, weight: semibold, mono: true),
            ]),
          ),
        ]),
      ),
    );
  }
}


/// 6 Dec 2026 (Aman): a Captain who reaches a car before its booked window may start
/// anyway, after a warning that the vehicle might not be there. Only on the booking's
/// own day; a job on a later day says when it can start.
Future<bool> confirmEarlyStart(BuildContext context, String id) async {
  final store = context.store;
  if (!store.isLive || store.earlyOk.contains(id)) return true;
  final opens = store.opensAt(id);
  if (opens == null) return true;
  final now = DateTime.now();
  final clock = '${opens.hour % 12 == 0 ? 12 : opens.hour % 12}:${opens.minute.toString().padLeft(2, '0')} ${opens.hour < 12 ? 'AM' : 'PM'}';
  if (opens.year != now.year || opens.month != now.month || opens.day != now.day) {
    store.set(() => store.toast = store.t('This booking is on ${Fmt.day(opens)}. You can start it that day.', 'यह बुकिंग ${Fmt.day(opens)} की है। उसी दिन शुरू कर सकते हैं।', 'ఈ బుకింగ్ ${Fmt.day(opens)} నాడు. ఆ రోజు ప్రారంభించవచ్చు.'));
    return false;
  }
  final ok = await showWSheet<bool>(context, height: 360, gutter: WSpace.gutterCaptain, builder: (sheet) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      const WIconBox(WIcon.clock, size: 52, tone: Tone.wait, radius: 26),
      const SizedBox(height: 14),
      WText(store.t('Starting before $clock?', '$clock से पहले शुरू करें?', '$clock కంటే ముందే ప్రారంభించాలా?'), WType.section, weight: semibold),
      const SizedBox(height: 6),
      WText(store.t('This booking is for $clock. The vehicle might not be there yet. You can still start now; we’ll tell the owner.', 'यह बुकिंग $clock की है। गाड़ी शायद अभी वहाँ न हो। फिर भी अभी शुरू कर सकते हैं; हम मालिक को बता देंगे।', 'ఈ బుకింగ్ $clock కి. వాహనం ఇంకా అక్కడ ఉండకపోవచ్చు. అయినా ఇప్పుడే ప్రారంభించవచ్చు; యజమానికి తెలియజేస్తాం.'), WType.body),
      const Spacer(),
      WButton(store.t('Start now', 'अभी शुरू करें', 'ఇప్పుడే ప్రారంభించండి'), size: ButtonSize.captain, onTap: () => Navigator.of(sheet).pop(true)),
      const SizedBox(height: 8),
      WButton(store.t('Wait', 'रुकें', 'వేచి ఉండండి'), kind: ButtonKind.outline, size: ButtonSize.captain, onTap: () => Navigator.of(sheet).pop(false)),
    ],
  ));
  if (ok != true) return false;
  store.set(() => store.earlyOk.add(id));
  return true;
}
