import 'dart:async';

import 'package:flutter/material.dart';
import 'package:washkrew_ui/washkrew_ui.dart';
import 'package:washkrew_firebase/washkrew_firebase.dart';

import '../data/models.dart';
import '../data/store.dart';
import 'gate_pass.dart';
import 'common.dart';
import 'booking_ai_setting.dart';

// MARK: C14 Log in (C14b invalid)

class LoginScreen extends StatefulWidget {
  const LoginScreen({super.key, this.showError = false});
  final bool showError;
  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  late String phone = widget.showError ? '98480112' : '';
  bool error = false;
  bool loading = false;
  String? backendMessage;

  bool get valid => Validators.isValidMobile(phone);

  Future<void> _submit() async {
    if (!valid) {
      setState(() => error = true);
      return;
    }
    setState(() => loading = true);
    try {
      await context.store.requestOtp(Validators.digitsOnly(phone).substring(0, 10));
    } catch (e) {
      if (mounted) {
        setState(() {
          loading = false;
          backendMessage = backendError(e);
        });
      }
      return;
    }
    if (!mounted) return;
    setState(() => loading = false);
    context.router.push(const R(N.otp));
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store;
    final showErr = error || widget.showError;
    return WScreen(
      header: const PlainHeader(),
      footer: WFooterBar(
        showCall: false,
        child: WButton('Get code', enabled: phone.isNotEmpty && (valid || !showErr), loading: loading, onTap: _submit),
      ),
      children: [
        WTitleBlock(
          store.isLive ? 'What’s your number?' : 'Almost done. What’s your number?',
          top: 8,
          subtitle: store.isLive ? 'We’ll send a code, then open your account or help you sign up.' : store.returningCustomer ? 'We’ll send a 6-digit code to find your account.' : 'We’ll send a 6-digit code. Then just your name.',
        ),
        if(!store.isLive) WSegmented(
          options: const ['I’m new here', 'I’ve booked before'],
          selection: store.returningCustomer ? 1 : 0,
          onChanged: (i) => store.set(() => store.returningCustomer = i == 1),
        ),
        const SizedBox(height: 18),
        if (backendMessage != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 14),
            child: WText(backendMessage!, WType.caption, color: WColor.destructive),
          ),
        WPhoneField(
          number: phone,
          error: showErr && !valid ? 'Enter all 10 digits' : null,
          onChanged: (v) => setState(() {
            phone = v;
            error = false;
          }),
        ),
      ],
    );
  }
}

// MARK: C15 Enter the code (C15b wrong, C15c expired)

class OtpScreen extends StatefulWidget {
  const OtpScreen({super.key, this.start = OtpStart.entering});
  final OtpStart start;
  @override
  State<OtpScreen> createState() => _OtpScreenState();
}

class _OtpScreenState extends State<OtpScreen> {
  late String code = widget.start == OtpStart.wrong ? '482190' : '';
  late OtpStart state = widget.start;
  int triesLeft = 2;
  int seconds = 24;
  bool loading = false;
  String? backendMessage;

  Future<void> _resend() async {
    if (loading) return;
    setState(() {
      loading = true;
      backendMessage = null;
    });
    try {
      await context.store.requestOtp(context.store.pendingPhone);
      if (mounted) {
        setState(() {
          seconds = 30;
          state = OtpStart.entering;
          code = '';
        });
      }
    } catch (e) {
      if (mounted) setState(() => backendMessage = backendError(e));
    }
    if (mounted) setState(() => loading = false);
  }

  late final Timer _timer = Timer.periodic(const Duration(seconds: 1), (_) {
    if (seconds > 0) setState(() => seconds--);
  });

  @override
  void initState() {
    super.initState();
    _timer;
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  Future<void> _verify([String? c]) async {
    final v = c ?? code;
    if (loading || v.length != 6) return;
    setState(() => loading = true);
    OtpResult? r;
    try {
      r = await context.store.verifyOtp(v);
    } catch (e) {
      if (mounted) setState(() => backendMessage = backendError(e));
    }
    if (!mounted) return;
    setState(() => loading = false);
    final router = context.router;
    if (r == null) {
      if (!context.store.isLive) router.go(N.offline);
    } else if (r.kind == 'ok') {
      // Returning customers: phone + code only. New customers also give their name.
      if (r.isNew && (context.store.isLive || !context.store.returningCustomer)) {
        router.go(N.name);
      } else {
        router.finishLogin(reviewOnly: context.store.isLive);
      }
    } else if (r.kind == 'wrong') {
      setState(() {
        triesLeft = r!.triesLeft;
        state = OtpStart.wrong;
      });
    } else {
      setState(() {
        state = OtpStart.expired;
        code = '';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store;
    return WScreen(
      header: const PlainHeader(),
      footer: WFooterBar(
        showCall: false,
        child: WButton('Verify', enabled: code.length == 6 && state == OtpStart.entering, loading: loading, onTap: _verify),
      ),
      children: [
        const Padding(padding: EdgeInsets.only(top: 8), child: WText('Enter the code', WType.screen)),
        Padding(
          padding: const EdgeInsets.only(top: 6, bottom: 22),
          child: Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              WText('Sent to ${Fmt.phone(store.pendingPhone.isEmpty ? AppStore.samplePhone : store.pendingPhone)}. ', WType.body),
              WLink(
                'Change',
                minHeight: 22,
                onTap: () {
                  store.live?.invalidateOtp();
                  context.router.pop();
                },
              ),
            ],
          ),
        ),
        Align(
          alignment: Alignment.centerLeft,
          child: WOtpField(
            code: code,
            error: state == OtpStart.wrong,
            boxSize: 46,
            onChanged: (v) {
              setState(() {
                code = v;
                if (state == OtpStart.wrong && v.length < 6) state = OtpStart.entering;
              });
              if (v.length == 6) _verify(v);
            },
          ),
        ),
        if (state == OtpStart.entering) ...[
          Padding(padding: const EdgeInsets.only(top: 22), child: WText(seconds > 0 ? 'Resend code in ${Fmt.clock(seconds)}' : '', WType.caption)),
          if (seconds == 0)
            Align(
              alignment: Alignment.centerLeft,
              child: WLink('Resend code', onTap: _resend),
            ),
        ],
        if (state == OtpStart.wrong)
          Padding(
            padding: const EdgeInsets.only(top: 18),
            child: Row(
              children: [
                const WIconView(WIcon.warning, size: 13, color: WColor.destructive),
                const SizedBox(width: 6),
                WText('That code doesn’t match. $triesLeft tries left.', WType.caption, color: WColor.destructive),
              ],
            ),
          ),
        if (state == OtpStart.expired) ...[
          const SizedBox(height: 22),
          WBanner(tone: Tone.wait, icon: WIcon.clock, text: 'That code expired. Get a new one.', actionTitle: 'Resend', onAction: _resend),
          const SizedBox(height: 20),
          Align(
            alignment: Alignment.centerLeft,
            child: WButton('Get the code on a call instead', kind: ButtonKind.text, fullWidth: false, onTap: () => store.blockLive()),
          ),
        ],
        if (backendMessage != null)
          Padding(
            padding: const EdgeInsets.only(top: 18),
            child: WText(backendMessage!, WType.caption, color: WColor.destructive),
          ),
        if (!store.isLive)
          const Padding(
            padding: EdgeInsets.only(top: 30),
            child: WText('Demo code: 123456', WType.caption, color: WColor.muted),
          ),
      ],
    );
  }
}

// MARK: C16 Your name

class NameScreen extends StatefulWidget {
  const NameScreen({super.key});
  @override
  State<NameScreen> createState() => _NameScreenState();
}

class _NameScreenState extends State<NameScreen> {
  late String name = context.store.customer?.name ?? '';
  bool tried = false;
  @override
  Widget build(BuildContext context) => WScreen(
    // The number is verified: the name is mandatory, so there's no way back past it.
    header: PlainHeader(leading: context.store.isLive ? null : WIcon.left),
    footer: WFooterBar(
      showCall: false,
      child: WButton(
        'Continue',
        onTap: () async {
          final router = context.router, store = context.store;
          // Standard missing-information highlight, on this screen, before moving on.
          if (!Validators.isValidName(name)) {
            setState(() => tried = true);
            return;
          }
          try {
            await store.updateName(name);
          } catch (e) {
            store.set(() => store.toast = backendError(e));
            return;
          }
          router.finishLogin(reviewOnly: store.isLive);
        },
      ),
    ),
    children: [
      const WTitleBlock('What should we call you?', subtitle: 'Your captain sees your first name only.', top: 8),
      WTextField(
        label: 'Your name',
        value: name,
        placeholder: 'Your name',
        error: tried && !Validators.isValidName(name) ? 'Add your full name to continue.' : null,
        caps: TextCapitalization.words,
        autofocus: true,
        onChanged: (v) => setState(() => name = v),
      ),
    ],
  );
}

// MARK: C18 Paying (C18b failed, C18c pending)

class PayingScreen extends StatefulWidget {
  const PayingScreen({super.key, this.initial = PayView.processing});
  final PayView initial;
  @override
  State<PayingScreen> createState() => _PayingScreenState();
}

class _PayingScreenState extends State<PayingScreen> {
  late PayView view = widget.initial;
  bool checking = false;
  bool running = false;

  @override
  void initState() {
    super.initState();
    if (widget.initial == PayView.processing) WidgetsBinding.instance.addPostFrameCallback((_) => _run());
  }

  Future<void> _run() async {
    if (running) return;
    running = true;
    final store = context.store, router = context.router;
    _failureMessage = null;
    PaymentOutcome outcome;
    try {
      outcome = await store.createOrderAndPay();
    } catch (e) {
      _failureMessage = e is TestBookingUnavailable ? 'Team test booking is unavailable on this server. No payment was taken. Return to review and try again.' : backendError(e);
      store.set(() => store.toast = _failureMessage);
      outcome = PaymentOutcome.failed;
    }
    running = false;
    if (!mounted) return;
    if (!_openResolvedBooking(store, router, outcome)) {
      setState(() => view = outcome == PaymentOutcome.failed ? PayView.failed : PayView.pending);
    }
  }

  String? _failureMessage;

  Future<void> _check() async {
    final store = context.store, router = context.router;
    setState(() => checking = true);
    try {
      final outcome = await store.checkPendingPayment();
      if (!mounted) return;
      _openResolvedBooking(store, router, outcome);
    } catch (e) {
      store.set(() => store.toast = backendError(e));
    }
    if (!mounted) return;
    setState(() => checking = false);
  }

  bool _openResolvedBooking(AppStore store, AppRouter router, PaymentOutcome outcome) {
    if (store.isLive && store.checkoutCancelled) {
      store.set(() => store.toast = 'Payment cancelled. Review your booking or choose another vehicle.');
      router.replace([R(store.draft.type!=null&&store.draft.place!=null&&store.draft.slot!=null?N.review:N.vehicleType)]);
      return true;
    }
    final order = store.currentOrder;
    if (store.isLive && order?.status == OrderStatus.cancelled) {
      router.replace([R(N.live, id: order!.id)]);
      return true;
    }
    if (outcome == PaymentOutcome.success && store.planJustPaid) {
      store.planJustPaid = false;
      router.replace(const [R(N.purchaseConfirmation)]);
      return true;
    }
    if (outcome == PaymentOutcome.success) {
      router.replace(const [R(N.booked)]);
      return true;
    }
    return false;
  }

  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    return PopScope(
      canPop: false,
      child: WScreen(
        scrolls: false,
        header: view == PayView.processing ? const SizedBox(height: 56) : const PlainHeader(),
        children: [
          Expanded(
            child: switch (view) {
              PayView.processing => WFullState(
                icon: WIcon.clock,
                title: !store.isLive || store.checkoutStage == CheckoutStage.confirming
                    ? 'Confirming payment'
                    : store.checkoutStage == CheckoutStage.savingAttachments ? 'Saving your photos and notes' : 'Opening secure payment',
                message: !store.isLive || store.checkoutStage == CheckoutStage.confirming
                    ? 'Don’t close the app. This takes a few seconds.'
                    : store.checkoutStage == CheckoutStage.savingAttachments ? 'Uploading your booking attachments securely.' : 'Connecting to Razorpay…',
                spinning: true,
              ),
              PayView.failed => WFullState(
                icon: WIcon.receipt,
                tone: Tone.error,
                title: 'Payment didn’t go through',
                message: store.isLive
                    ? (_failureMessage ?? 'Payment could not be completed. Check its status before trying again or changing method.')
                    : 'Your bank declined it. No money was taken. Try again or use another method.',
                primary: 'Try again',
                secondary: store.isLive ? 'Back to booking' : 'Change method',
                onPrimary: () {
                  store.set(() => store.demo.payment = PaymentOutcome.success);
                  setState(() => view = PayView.processing);
                  _run();
                },
                onSecondary: () {
                  if (store.isLive) {
                    router.replace(const [R(N.review)]);
                    return;
                  }
                  router.pop();
                  Future.delayed(const Duration(milliseconds: 450), () => router.openPaySheet(true));
                },
              ),
              PayView.pending => WFullState(
                icon: WIcon.clock,
                tone: Tone.wait,
                title: 'Waiting for your bank',
                message: store.isLive && store.currentOrder?.liveCancelPolicy?['kind'] == 'walletByTime' ? 'We are verifying your payment. Check this booking again before paying again. If payment is captured but we cannot provide the wash, the eligible value returns to your wallet.' : 'We haven’t heard back yet. If money left your account, it will be refunded automatically within 3 days.',
                primary: checking ? 'Checking…' : 'Check again',
                secondary: 'Call support',
                onPrimary: _check,
                onSecondary: callSupport,
              ),
            },
          ),
        ],
      ),
    );
  }
}

// MARK: C19 You're booked

class BookedScreen extends StatelessWidget {
  const BookedScreen({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    final o = store.currentOrder;
    // The booking details open tracking; there's no separate "Track" button.
    // v2 SH-NOTIFY: no second ask after booking when the customer already answered the first one.
    void track() => router.replace([R(store.customer?.notificationsOn == true || store.notifyAsked ? N.live : N.notifyAsk)]);
    return WScreen(
      header: const SizedBox(height: 30),
      footer: WFooterBar(
        showCall: false,
        child: WButton(
          'Go home',
          onTap: () {
            router.tab = 0;
            router.popToRoot();
          },
        ),
      ),
      children: [
        Column(
          children: [
            const WStateCircle(WIcon.check, tone: Tone.ok),
            const SizedBox(height: 20),
            const WText('You’re booked', WType.screen),
            const SizedBox(height: 10),
            Pressable(
              label: 'Track this booking',
              onTap: track,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                decoration: ShapeDecoration(
                  color: WColor.canvas,
                  shape: const StadiumBorder(side: BorderSide(color: WColor.border)),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Flexible(child: WText('${o?.slot.full ?? 'Today, 8 – 10 AM'} · ${o?.vehicle.plate ?? 'TS 09 EA 4521'}', WType.body, color: WColor.heading)),
                    const SizedBox(width: 6),
                    const WIconView(WIcon.chevron, size: 11, color: WColor.secondary),
                  ],
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 24),
        if(o!=null)BookingAiPhotoSetting(key:ValueKey('ai-${o.id}'),order:o),
        // v2 CU-LIVE: upload the gate pass here instead of the unconnected WhatsApp step.
        if (o != null) GatePassCard(order: o),
        const SizedBox(height: 18),
        if (store.isLive && o?.captain != null)
          WBanner(tone: Tone.info, icon: WIcon.search, text: '${o!.captain!.name} accepted your booking. Open tracking for the latest status.')
        else if (o != null && o.slotAhead)
          WBanner(tone: Tone.info, icon: WIcon.calendar, text: store.isLive && usesCancellationQuote(o.liveCancelPolicy) ? 'We’ll assign a Captain before your slot and notify you. ${cancellationPolicyText(o.liveCancelPolicy!)}' : 'We’ll assign a Captain before your slot and notify you. Changed your mind? You can cancel in the first 15 minutes.')
        else
          const WBanner(tone: Tone.info, icon: WIcon.search, text: 'We’re finding a captain now. We’ll notify you when someone accepts.'),
      ],
    );
  }
}

// MARK: C19b WhatsApp bot (reference)

class WhatsAppScreen extends StatelessWidget {
  const WhatsAppScreen({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    final o = store.currentOrder;
    final pad = MediaQuery.paddingOf(context);
    final base = wStyle(WType.body, size: 14.5, color: WColor.heading);
    Widget bubble(String time, List<(String, FontWeight?)> spans) => Align(
      alignment: Alignment.centerLeft,
      child: Container(
        constraints: const BoxConstraints(maxWidth: 260),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(color: WColor.white, borderRadius: BorderRadius.circular(10)),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            Text.rich(
              TextSpan(
                children: [
                  for (final s in spans)
                    TextSpan(
                      text: s.$1,
                      style: s.$2 == null ? base : base.copyWith(fontWeight: s.$2),
                    ),
                ],
              ),
            ),
            const SizedBox(height: 4),
            WText(time, WType.small),
          ],
        ),
      ),
    );
    return Material(
      color: const Color(0xFFECE5DD),
      child: Column(
        children: [
          Container(
            color: WColor.white,
            padding: EdgeInsets.fromLTRB(12, pad.top + 6, 12, 6),
            child: Row(
              children: [
                Pressable(
                  onTap: router.pop,
                  label: 'Go back',
                  child: const SizedBox(width: 36, height: 44, child: Center(child: WIconView(WIcon.left, size: 18))),
                ),
                const SizedBox(width: 10),
                const BrandMark(size: 26, showName: false),
                const SizedBox(width: 10),
                const Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [WText(Brand.name, WType.title), WText('Business account', WType.caption)],
                ),
              ],
            ),
          ),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.all(16),
              children: [
                bubble('7:42 AM', [
                  ('Booking confirmed\n', null),
                  (o?.vehicle.plate ?? 'TS 09 EA 4521', bold),
                  (
                    ' · ${o?.vehicle.type.shortName ?? 'Hatchback'}\n${o?.slot.full ?? 'Today, 8 – 10 AM'}\n${o?.place.title ?? 'My Home Avatar, Tower 3'}, ${o?.place.parkingShort ?? 'B2 slot 41'}\n${Fmt.rupees(o?.value ?? 149)} held safely',
                    null,
                  ),
                ]),
                const SizedBox(height: 12),
                bubble('7:42 AM', [
                  ('Please reply with your ', null),
                  ('society entry pass', bold),
                  (' (MyGate, NoBrokerHood or a photo of the gate pass). The captain needs it to get in.', null),
                ]),
                const SizedBox(height: 12),
                Align(
                  alignment: Alignment.centerRight,
                  child: Container(
                    padding: const EdgeInsets.all(4),
                    decoration: BoxDecoration(color: const Color(0xFFDCF8C6), borderRadius: BorderRadius.circular(12)),
                    child: Container(
                      width: 160,
                      height: 110,
                      decoration: BoxDecoration(color: WColor.photo, borderRadius: BorderRadius.circular(10)),
                      child: const Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          WIconView(WIcon.image, size: 20, color: WColor.secondary),
                          SizedBox(height: 6),
                          WText('MyGate pass', WType.small),
                        ],
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                bubble('7:44 AM', [('Got it. Pass saved for this booking. We’ll share it with your captain only.', null)]),
              ],
            ),
          ),
          Padding(
            padding: EdgeInsets.fromLTRB(14, 14, 14, 14 + pad.bottom),
            child: const WText('Reference only: WhatsApp is outside the app. Message templates for the bot.', WType.caption, align: TextAlign.center),
          ),
        ],
      ),
    );
  }
}

// MARK: C49a Notifications – first open (v2 SH-NOTIFY)

class NotifyFirstScreen extends StatelessWidget {
  const NotifyFirstScreen({super.key});
  @override
  Widget build(BuildContext context) {
    final store = context.store, router = context.router;
    return WNotifyAsk(
      status: store.pushStatus,
      title: 'Only what matters',
      message: 'We’ll notify you when your vehicle is washed, or if something needs you. No ads. No offers.',
      deniedHelp: 'Notifications are off for WashKrew. In Settings, tap Notifications and turn on Allow Notifications.',
      turnOnLabel: 'Turn on notifications',
      openSettingsLabel: 'Open Settings',
      notNowLabel: 'Not now',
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

// MARK: C49 Notifications ask

class NotifyAskScreen extends StatelessWidget {
  const NotifyAskScreen({super.key});
  @override
  Widget build(BuildContext context) => WScreen(
    scrolls: false,
    header: const PlainHeader(),
    children: [
      Expanded(
        child: WFullState(
          icon: WIcon.bell,
          title: 'Know when it’s done',
          message: 'We’ll tell you when a captain accepts and when the photos are ready. No spam.',
          primary: 'Turn on notifications',
          secondary: 'Not now',
          onPrimary: () {
            context.store.setNotifications(true);
            context.router.replace(const [R(N.live)]);
          },
          onSecondary: () => context.router.replace(const [R(N.live)]),
        ),
      ),
    ],
  );
}
