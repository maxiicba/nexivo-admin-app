import { Component, EventEmitter, Input, OnChanges, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { InputTextareaModule } from 'primeng/inputtextarea';
import { InputNumberModule } from 'primeng/inputnumber';
import { DropdownModule } from 'primeng/dropdown';
import { CheckboxModule } from 'primeng/checkbox';
import { TooltipModule } from 'primeng/tooltip';
import { Menu, MenuModule } from 'primeng/menu';
import { MessageService, ConfirmationService, MenuItem } from 'primeng/api';
import { Observable } from 'rxjs';
import {
  AdminCharge, AdminStatement, ChargePaymentMethod, NexivoTurnosAdminService,
} from '../../services/nexivo-turnos-admin.service';

type ReasonAction = 'void' | 'waive' | 'revert' | 'reject';

/**
 * Estado de cuenta de una suscripción de Turnos (pestaña del detalle):
 * resumen de deuda y cargos (devengamientos) con las operaciones de cobranza
 * — acreditar, anular, restaurar, revertir, rechazar transferencia, editar y
 * crear cargos manuales. Modelo de management-app `admin-account-billing`.
 */
@Component({
  selector: 'app-subscription-statement',
  standalone: true,
  imports: [
    CommonModule, FormsModule, ButtonModule, TableModule, TagModule, DialogModule,
    InputTextModule, InputTextareaModule, InputNumberModule, DropdownModule, CheckboxModule, TooltipModule, MenuModule,
  ],
  templateUrl: './subscription-statement.component.html',
  styleUrls: ['./subscription-statement.component.scss'],
})
export class SubscriptionStatementComponent implements OnChanges {
  @Input({ required: true }) subscriptionId!: string;
  /** Algo cambió el estado de la suscripción (ej. acreditar un período): el detalle recarga. */
  @Output() changed = new EventEmitter<void>();

  statement: AdminStatement | null = null;
  loading = false;
  saving = false;
  showVoided = false;

  // Acreditar
  markPaidDialog = false;
  markPaidCharge: AdminCharge | null = null;
  markPaidMethod: ChargePaymentMethod = 'bank_transfer';
  markPaidNotes = '';
  markPaidDate = '';
  methodOptions = [
    { label: 'Transferencia', value: 'bank_transfer' },
    { label: 'Mercado Pago (cobrado por fuera)', value: 'mercado_pago' },
    { label: 'Otro / efectivo', value: 'manual' },
  ];

  // Motivo (anular / revertir / rechazar transferencia)
  reasonDialog = false;
  reasonAction: ReasonAction = 'void';
  reasonCharge: AdminCharge | null = null;
  reasonText = '';
  /** Al revertir: volver atrás también el período de la suscripción. */
  reasonRollback = false;

  // Cargo manual (alta / edición)
  chargeDialog = false;
  editingCharge: AdminCharge | null = null;
  chargeConcept = '';
  chargeAmount: number | null = null;
  chargeDueDate = '';
  chargeNotes = '';
  // Corrección de un cargo ya pagado
  chargePaidAt = '';
  chargeMethod: ChargePaymentMethod = 'manual';

  constructor(
    private svc: NexivoTurnosAdminService,
    private messageService: MessageService,
    private confirmationService: ConfirmationService,
  ) {}

  ngOnChanges(): void {
    if (this.subscriptionId) this.load();
  }

  load(): void {
    this.loading = true;
    this.svc.getStatement(this.subscriptionId).subscribe({
      next: (st) => { this.statement = st; this.loading = false; },
      error: (err) => {
        this.loading = false;
        this.toastError(err, 'No se pudo cargar el estado de cuenta');
      },
    });
  }

  get visibleCharges(): AdminCharge[] {
    const charges = this.statement?.charges ?? [];
    return this.showVoided ? charges : charges.filter((c) => c.status !== 'voided');
  }

  isOpen(c: AdminCharge): boolean {
    return c.status === 'pending' || c.status === 'overdue';
  }

  formatCurrency(v: number | null | undefined): string {
    return `$${Number(v ?? 0).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
  }

  statusLabel(c: AdminCharge): string {
    if (this.isOpen(c) && c.transferReportedAt) return 'Transferencia informada';
    if (c.status === 'paid' && c.amount === 0) return 'Bonificado';
    return { pending: 'Por vencer', overdue: 'Vencido', paid: 'Pagado', voided: 'Anulado' }[c.status] ?? c.status;
  }

  statusTone(c: AdminCharge): 'success' | 'info' | 'warn' | 'danger' | 'neutral' {
    if (this.isOpen(c) && c.transferReportedAt) return 'info';
    return ({ pending: 'warn', overdue: 'danger', paid: 'success', voided: 'neutral' } as const)[c.status] ?? 'neutral';
  }

  /** "en 12 días" / "vence hoy" / "hace 3 días", sólo para cargos abiertos. */
  dueHint(c: AdminCharge): string {
    if (!this.isOpen(c)) return '';
    const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((startOfDay(new Date(c.dueDate)) - startOfDay(new Date())) / 86_400_000);
    if (days === 0) return 'vence hoy';
    if (days > 0) return days === 1 ? 'mañana' : `en ${days} días`;
    return days === -1 ? 'venció ayer' : `hace ${-days} días`;
  }

  /** Pagarlo (o bonificarlo) renueva la suscripción: es el período vigente o un alta. */
  renewsSubscription(c: AdminCharge): boolean {
    return this.isOpen(c) && c.isCurrentPeriod;
  }

  // ── Menú de acciones por cargo ────────────────────────────────────────────

  menuItems: MenuItem[] = [];

  openMenu(event: Event, c: AdminCharge, menu: Menu): void {
    const items: MenuItem[] = [];
    if (this.isOpen(c)) {
      items.push({ label: 'Editar importe, vencimiento…', icon: 'pi pi-pencil', command: () => this.openEditCharge(c) });
      if (c.transferReportedAt) {
        items.push({ label: 'Rechazar transferencia', icon: 'pi pi-times-circle', command: () => this.openReason(c, 'reject') });
      }
      if (this.canRollback(c)) {
        items.push({ label: 'Volver el período atrás', icon: 'pi pi-history', command: () => this.rollbackPeriod(c) });
      }
      items.push({ separator: true });
      items.push(this.renewsSubscription(c)
        ? { label: 'No cobrar este período', icon: 'pi pi-gift', command: () => this.openReason(c, 'waive') }
        : { label: 'Anular cargo', icon: 'pi pi-ban', styleClass: 'st-menu__danger', command: () => this.openReason(c, 'void') });
    } else if (c.status === 'paid') {
      items.push({ label: 'Corregir pago', icon: 'pi pi-pencil', command: () => this.openEditCharge(c) });
      items.push({ separator: true });
      items.push({ label: 'Revertir pago', icon: 'pi pi-undo', styleClass: 'st-menu__danger', command: () => this.openReason(c, 'revert') });
    }
    this.menuItems = items;
    menu.toggle(event);
  }

  get reasonConfirmLabel(): string {
    return { void: 'Anular', waive: 'No cobrar', revert: 'Revertir', reject: 'Rechazar' }[this.reasonAction];
  }

  private get waiveHint(): string {
    const c = this.reasonCharge;
    const until = c?.periodEnd ? ` hasta el ${new Date(c.periodEnd).toLocaleDateString('es-AR')}` : '';
    return c?.kind === 'activation'
      ? 'Aplica el plan sin cobrarlo y arranca un período nuevo. El cargo queda saldado en $0.'
      : `Bonifica el período: la suscripción se extiende${until} sin cobro, este cargo queda saldado en $0 y se genera el del período siguiente.`;
  }

  /** En edición del cargo vigente: ¿se está moviendo el vencimiento (= fin de período)? */
  get dueDateChanged(): boolean {
    const c = this.editingCharge;
    return !!c && !!this.chargeDueDate && this.chargeDueDate !== this.toYmd(c.dueDate);
  }

  /** Inicio que toma el período en curso al mover el vencimiento: un ciclo antes (igual que la API). */
  get movedPeriodStart(): Date | null {
    if (!this.chargeDueDate) return null;
    const d = new Date(`${this.chargeDueDate}T12:00:00`);
    d.setDate(d.getDate() - (this.editingCharge?.billingCycle === 'annual' ? 365 : 30));
    return d;
  }

  statusSeverity(c: AdminCharge): 'success' | 'info' | 'warning' | 'danger' | 'secondary' {
    if (this.isOpen(c) && c.transferReportedAt) return 'info';
    return ({ pending: 'warning', overdue: 'danger', paid: 'success', voided: 'secondary' } as const)[c.status] ?? 'secondary';
  }

  kindLabel(c: AdminCharge): string {
    if (c.kind === 'activation') return 'Alta / cambio de plan';
    if (c.kind === 'manual') return 'Cargo manual';
    if (c.isCurrentPeriod) return 'Período (vigente)';
    return this.canRollback(c) ? 'Período en curso (pago revertido)' : 'Período';
  }

  methodLabel(m: string | null): string {
    return ({ mercado_pago: 'Mercado Pago', bank_transfer: 'Transferencia', manual: 'Manual' } as Record<string, string>)[m ?? ''] ?? '—';
  }

  // ── Acreditar ─────────────────────────────────────────────────────────────

  openMarkPaid(c: AdminCharge): void {
    this.markPaidCharge = c;
    this.markPaidMethod = c.transferReportedAt ? 'bank_transfer' : 'manual';
    this.markPaidNotes = '';
    this.markPaidDate = this.today;
    this.markPaidDialog = true;
  }

  confirmMarkPaid(): void {
    if (!this.markPaidCharge || !this.markPaidDate || this.markPaidDate > this.today) return;
    this.saving = true;
    this.svc.markChargePaid(this.markPaidCharge.id, {
      method: this.markPaidMethod,
      notes: this.markPaidNotes.trim() || undefined,
      // Hoy es el default del servidor: sólo viaja si el cobro fue otro día.
      paidAt: this.markPaidDate !== this.today ? this.markPaidDate : undefined,
    }).subscribe({
      next: (st) => {
        this.statement = st;
        this.saving = false;
        this.markPaidDialog = false;
        this.messageService.add({ severity: 'success', summary: 'Acreditado', detail: 'Se registró el pago y se avisó al negocio por email.' });
        this.changed.emit();
      },
      error: (err) => { this.saving = false; this.toastError(err, 'No se pudo acreditar'); },
    });
  }

  // ── Anular / revertir / rechazar ──────────────────────────────────────────

  openReason(c: AdminCharge, action: ReasonAction): void {
    this.reasonCharge = c;
    this.reasonAction = action;
    this.reasonText = '';
    this.reasonRollback = action === 'revert' && !!c.coversCurrentPeriod;
    this.reasonDialog = true;
  }

  /** Cargo ya revertido cuyo pago había extendido la suscripción: se puede deshacer esa extensión. */
  canRollback(c: AdminCharge): boolean {
    return this.isOpen(c) && !!c.coversCurrentPeriod;
  }

  rollbackPeriod(c: AdminCharge): void {
    this.confirmationService.confirm({
      header: 'Volver el período atrás',
      message: `La suscripción vuelve a vencer el ${new Date(c.periodStart!).toLocaleDateString('es-AR')}, este cargo pasa a ser el del período vigente y el del período siguiente se anula. ¿Continuar?`,
      icon: 'pi pi-history',
      acceptLabel: 'Volver atrás',
      rejectLabel: 'Cancelar',
      accept: () => {
        this.svc.rollbackPeriod(c.id).subscribe({
          next: () => {
            this.messageService.add({ severity: 'success', summary: 'OK', detail: 'Período de la suscripción restaurado' });
            this.load();
            this.changed.emit();
          },
          error: (err) => this.toastError(err, 'No se pudo volver el período atrás'),
        });
      },
    });
  }

  get reasonTitle(): string {
    return { void: 'Anular cargo', waive: 'No cobrar este período', revert: 'Revertir pago', reject: 'Rechazar transferencia' }[this.reasonAction];
  }

  get reasonHint(): string {
    switch (this.reasonAction) {
      case 'void': return 'El cargo deja de ser deuda pero queda en el historial. Se puede restaurar.';
      case 'waive': return this.waiveHint;
      case 'revert': return 'El cargo vuelve a pendiente/vencido.';
      case 'reject': return 'Se borra el aviso de transferencia y se le envía al negocio un email con el motivo.';
    }
  }

  confirmReason(): void {
    const c = this.reasonCharge;
    const reason = this.reasonText.trim();
    if (!c || !reason) return;
    this.saving = true;
    const req: Observable<unknown> = this.reasonAction === 'void'
      ? this.svc.voidCharge(c.id, reason)
      : this.reasonAction === 'waive'
        ? this.svc.waiveCharge(c.id, reason)
      : this.reasonAction === 'revert'
        ? this.svc.revertCharge(c.id, reason, this.reasonRollback)
        : this.svc.rejectTransfer(c.id, reason);
    req.subscribe({
      next: () => {
        this.saving = false;
        this.reasonDialog = false;
        this.messageService.add({ severity: 'success', summary: 'OK', detail: this.reasonTitle + ': listo' });
        this.load();
        this.changed.emit();
      },
      error: (err) => { this.saving = false; this.toastError(err, 'No se pudo completar la acción'); },
    });
  }

  restore(c: AdminCharge): void {
    this.confirmationService.confirm({
      header: 'Restaurar cargo',
      message: `"${c.concept}" vuelve a ser deuda del negocio. ¿Continuar?`,
      icon: 'pi pi-replay',
      acceptLabel: 'Restaurar',
      rejectLabel: 'Cancelar',
      accept: () => {
        this.svc.restoreCharge(c.id).subscribe({
          next: () => { this.load(); this.changed.emit(); },
          error: (err) => this.toastError(err, 'No se pudo restaurar'),
        });
      },
    });
  }

  // ── Cargo manual / edición ────────────────────────────────────────────────

  openNewCharge(): void {
    this.editingCharge = null;
    this.chargeConcept = '';
    this.chargeAmount = null;
    this.chargeDueDate = new Date().toISOString().slice(0, 10);
    this.chargeNotes = '';
    this.chargeDialog = true;
  }

  openEditCharge(c: AdminCharge): void {
    this.editingCharge = c;
    this.chargeConcept = c.concept;
    this.chargeAmount = c.amount;
    this.chargeDueDate = this.toYmd(c.dueDate);
    this.chargeNotes = c.adminNotes ?? '';
    this.chargePaidAt = this.toYmd(c.paidAt);
    this.chargeMethod = c.paymentMethod ?? 'manual';
    this.chargeDialog = true;
  }

  /**
   * Cargo PERIOD vigente y abierto: turnos-api lo mantiene en espejo de la
   * suscripción, así que concepto y vencimiento no se editan (sí el importe).
   */
  isManaged(c: AdminCharge | null): boolean {
    return !!c && c.kind === 'period' && c.isCurrentPeriod && this.isOpen(c);
  }

  /** Cobrado por Mercado Pago (con comprobante de MP): importe, fecha y medio no se corrigen. */
  isMpLocked(c: AdminCharge | null): boolean {
    if (!c || c.status !== 'paid' || !c.paymentId) return false;
    return !!this.statement?.payments?.find((p) => p.id === c.paymentId)?.mpPaymentId;
  }

  /** Diferencia contra el precio de lista mientras se edita un cargo de plan. */
  get chargeAmountHint(): string {
    const c = this.editingCharge;
    if (!c || c.kind === 'manual' || this.chargeAmount === null) return '';
    const diff = Math.round((this.chargeAmount - c.grossAmount) * 100) / 100;
    const list = `Precio de lista ${this.formatCurrency(c.grossAmount)}.`;
    if (diff < 0) return `${list} Queda con ${this.formatCurrency(-diff)} de descuento.`;
    if (diff > 0) return `${list} Queda con ${this.formatCurrency(diff)} de recargo.`;
    return list;
  }

  get chargeFormValid(): boolean {
    if (this.chargeAmount === null || this.chargeAmount < 0) return false;
    const c = this.editingCharge;
    if (!c) return !!this.chargeConcept.trim() && this.chargeAmount > 0 && !!this.chargeDueDate;
    if (!this.chargeDueDate || (!this.isManaged(c) && !this.chargeConcept.trim())) return false;
    if (c.status === 'paid' && !this.isMpLocked(c) && (!this.chargePaidAt || this.chargePaidAt > this.today)) return false;
    return true;
  }

  saveCharge(): void {
    if (!this.chargeFormValid) return;
    const c = this.editingCharge;
    if (!c) {
      this.submitCharge(this.svc.createCharge(this.subscriptionId, {
        concept: this.chargeConcept.trim(),
        amount: this.chargeAmount!,
        dueDate: this.chargeDueDate,
        adminNotes: this.chargeNotes.trim() || undefined,
      }), 'Cargo creado');
      return;
    }

    // Sólo viaja lo que cambió: así un campo sin tocar no pisa nada.
    const body: Parameters<NexivoTurnosAdminService['updateCharge']>[1] = {};
    const paid = c.status === 'paid';
    const locked = this.isMpLocked(c);
    if (!locked && this.chargeAmount !== c.amount) body.amount = this.chargeAmount!;
    const managed = this.isManaged(c);
    if (!managed && this.chargeConcept.trim() !== c.concept) body.concept = this.chargeConcept.trim();
    // En el cargo vigente esto mueve el fin de período de la suscripción.
    const movesPeriod = managed && this.dueDateChanged;
    if (this.dueDateChanged) body.dueDate = this.chargeDueDate;
    if (paid && !locked) {
      if (this.chargePaidAt !== this.toYmd(c.paidAt)) body.paidAt = this.chargePaidAt;
      if (this.chargeMethod !== c.paymentMethod) body.paymentMethod = this.chargeMethod;
    }
    if (this.chargeNotes !== (c.adminNotes ?? '')) body.adminNotes = this.chargeNotes;

    if (!Object.keys(body).length) {
      this.chargeDialog = false;
      return;
    }
    this.submitCharge(this.svc.updateCharge(c.id, body), paid ? 'Pago corregido' : movesPeriod ? 'Vencimiento y fin de período actualizados' : 'Cargo actualizado', paid || movesPeriod);
  }

  private submitCharge(req: Observable<unknown>, okDetail: string, notifyParent = false): void {
    this.saving = true;
    req.subscribe({
      next: () => {
        this.saving = false;
        this.chargeDialog = false;
        this.messageService.add({ severity: 'success', summary: 'OK', detail: okDetail });
        this.load();
        // La pestaña Pagos del detalle muestra el comprobante corregido.
        if (notifyParent) this.changed.emit();
      },
      error: (err) => { this.saving = false; this.toastError(err, 'No se pudo guardar el cargo'); },
    });
  }

  /** ISO → `YYYY-MM-DD` en hora local (un pago de las 22 hs no salta al día siguiente). */
  private toYmd(iso: string | null | undefined): string {
    if (!iso) return '';
    const d = new Date(iso);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  get today(): string {
    return this.toYmd(new Date().toISOString());
  }

  // ── Export ────────────────────────────────────────────────────────────────

  exportCsv(): void {
    if (!this.statement) return;
    const d = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('es-AR') : '');
    const n = (v: number) => Number(v || 0).toFixed(2).replace('.', ',');
    const esc = (v: string) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [['Tipo', 'Concepto', 'Vencimiento', 'Lista', 'Descuento', 'Importe', 'Estado', 'Pagado', 'Medio', 'Anulado por']];
    for (const c of this.statement.charges) {
      rows.push([
        this.kindLabel(c), c.concept, d(c.dueDate), n(c.grossAmount), n(c.discountAmount), n(c.amount),
        this.statusLabel(c), d(c.paidAt), c.paymentMethod ? this.methodLabel(c.paymentMethod) : '', c.voidReason ?? '',
      ]);
    }
    const csv = '﻿' + rows.map((r) => r.map(esc).join(';')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `estado-cuenta-${this.statement.business?.slug ?? this.subscriptionId}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  private toastError(err: any, fallback: string): void {
    const msg = err?.error?.message;
    this.messageService.add({ severity: 'error', summary: 'Error', detail: Array.isArray(msg) ? msg.join(' ') : msg || fallback });
  }
}
