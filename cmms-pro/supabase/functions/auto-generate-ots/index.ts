// ============================================================
//  CMMS Pro — Edge Function: auto-generate-ots
//  Archivo: supabase/functions/auto-generate-ots/index.ts
//
//  Cómo desplegar:
//    supabase functions deploy auto-generate-ots
//
//  Cómo programar (cron diario a las 6:00 AM):
//    Supabase Dashboard → Edge Functions → Schedule
//    Cron: 0 6 * * *
//
//  También se puede invocar manualmente desde el Dashboard
//  o desde el botón "Generar OTs" del admin.
// ============================================================

import { serve }         from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient }  from 'https://esm.sh/@supabase/supabase-js@2';

// ── Tipos ─────────────────────────────────────────────────────────
interface Asset {
  id:          string;
  code:        string;
  name:        string;
  area_id:     string;
  criticality: 'high' | 'med' | 'low';
  status:      string;
}

interface MaintenanceType {
  id:             string;
  name:           string;
  category:       string;
  frequency_days: number;
}

interface Template {
  id:                  string;
  name:                string;
  asset_type:          string;
  maintenance_type_id: string;
}

interface GeneratedOT {
  code:           string;
  asset_id:       string;
  asset_name:     string;
  template_id:    string | null;
  scheduled_date: string;
  priority:       number;
  reason:         string;
}

// ── Respuesta de resultados ───────────────────────────────────────
interface RunResult {
  generated:  GeneratedOT[];
  skipped:    { asset_id: string; asset_name: string; reason: string }[];
  errors:     { asset_id: string; error: string }[];
  run_at:     string;
  next_run:   string;
}

// ════════════════════════════════════════════════════════════════
//  HANDLER PRINCIPAL
// ════════════════════════════════════════════════════════════════
serve(async (req: Request) => {
  // Permitir CORS para llamadas desde el Dashboard admin
  const corsHeaders = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Content-Type':                 'application/json',
  };

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    // ── Inicializar cliente con SERVICE_ROLE (necesario para bypass RLS) ──
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { persistSession: false } }
    );

    // ── Leer parámetros opcionales del body ──
    let params: { dry_run?: boolean; asset_type?: string; force_all?: boolean } = {};
    try { params = await req.json(); } catch { /* body vacío → OK */ }

    const isDryRun   = params.dry_run  ?? false;
    const assetTypeFilter = params.asset_type;

    console.log(`[AutoOTs] Iniciando. dry_run=${isDryRun}, asset_type=${assetTypeFilter ?? 'todos'}`);

    const result: RunResult = {
      generated: [],
      skipped:   [],
      errors:    [],
      run_at:    new Date().toISOString(),
      next_run:  getNextRunDate(),
    };

    const today    = new Date();
    const todayStr = today.toISOString().split('T')[0];

    // ── 1. Cargar activos activos ──────────────────────────────────
    let assetsQuery = supabaseAdmin
      .from('assets')
      .select('id, code, name, area_id, asset_type, criticality')
      .eq('status', 'active');

    if (assetTypeFilter) assetsQuery = assetsQuery.eq('asset_type', assetTypeFilter);

    const { data: assets, error: assetsErr } = await assetsQuery;
    if (assetsErr) throw new Error(`Error cargando activos: ${assetsErr.message}`);

    // ── 2. Cargar tipos de mantenimiento con frecuencia ────────────
    const { data: maintTypes, error: mtErr } = await supabaseAdmin
      .from('maintenance_types')
      .select('id, name, category, frequency_days')
      .in('category', ['preventive', 'predictive', 'inspection'])
      .not('frequency_days', 'is', null);
    if (mtErr) throw new Error(`Error cargando tipos: ${mtErr.message}`);

    // ── 3. Cargar plantillas disponibles ──────────────────────────
    const { data: templates } = await supabaseAdmin
      .from('checklist_templates')
      .select('id, name, asset_type, maintenance_type_id')
      .eq('is_active', true);

    // ── 4. Cargar técnicos activos (para auto-asignación) ──────────
    const { data: technicians } = await supabaseAdmin
      .from('profiles')
      .select('id, full_name')
      .eq('role', 'technician')
      .eq('is_active', true);

    // ── 5. Contar OTs existentes (para código único) ───────────────
    const { count: otCount } = await supabaseAdmin
      .from('work_orders')
      .select('*', { count: 'exact', head: true });
    let otCounter = (otCount || 0) + 1;

    // ── 6. Procesar cada activo ────────────────────────────────────
    for (const asset of (assets as Asset[])) {
      for (const mt of (maintTypes as MaintenanceType[])) {
        try {
          // ¿Existe OT reciente para este activo + tipo de mantenimiento?
          const cutoffDate = new Date(today);
          cutoffDate.setDate(cutoffDate.getDate() - mt.frequency_days);

          const { data: existingOTs } = await supabaseAdmin
            .from('work_orders')
            .select('id, scheduled_date, status')
            .eq('asset_id', asset.id)
            .gte('scheduled_date', cutoffDate.toISOString().split('T')[0])
            .not('status', 'eq', 'cancelled')
            .limit(1);

          if (existingOTs && existingOTs.length > 0) {
            result.skipped.push({
              asset_id:   asset.id,
              asset_name: asset.name,
              reason:     `OT reciente encontrada (${existingOTs[0].scheduled_date}) para ${mt.name}`,
            });
            continue;
          }

          // ── Buscar plantilla adecuada ──────────────────────────
          const template = (templates as Template[])?.find(
            t => t.asset_type === asset.asset_type &&
                 t.maintenance_type_id === mt.id
          ) || (templates as Template[])?.find(
            t => t.asset_type === asset.asset_type
          ) || null;

          // ── Calcular prioridad según criticidad + overdue ───────
          let priority = 3; // Media por defecto
          if (asset.criticality === 'high')   priority = 4;
          if (asset.criticality === 'high' && mt.category === 'predictive') priority = 5;
          if (asset.criticality === 'low')    priority = 2;

          // ── Calcular fecha: hoy + (frecuencia si está vencido) ──
          const scheduledDate = todayStr;

          // ── Auto-asignar técnico (round-robin básico) ───────────
          const techList = technicians || [];
          const techIndex = otCounter % (techList.length || 1);
          const assignedTo = techList[techIndex]?.id || null;

          // ── Generar código único ───────────────────────────────
          const year = today.getFullYear();
          const code = `OT-${year}-${String(otCounter).padStart(4, '0')}`;

          const otData = {
            code,
            asset_id:       asset.id,
            template_id:    template?.id || null,
            assigned_to:    assignedTo,
            scheduled_date: scheduledDate,
            priority,
            status:         'pending',
            notes:          `OT generada automáticamente · ${mt.name} · Frecuencia: ${mt.frequency_days} días`,
          };

          if (!isDryRun) {
            const { error: insertErr } = await supabaseAdmin
              .from('work_orders')
              .insert(otData);
            if (insertErr) throw new Error(insertErr.message);
          }

          result.generated.push({
            code,
            asset_id:       asset.id,
            asset_name:     asset.name,
            template_id:    template?.id || null,
            scheduled_date: scheduledDate,
            priority,
            reason:         `${mt.name} vencido (cada ${mt.frequency_days} días)`,
          });
          otCounter++;

        } catch (err) {
          result.errors.push({ asset_id: asset.id, error: (err as Error).message });
        }
      }
    }

    // ── 7. Notificar al Planner si se generaron OTs ────────────────
    if (result.generated.length > 0 && !isDryRun) {
      // Insertar alerta especial en predictive_alerts como notificación
      const { data: firstAsset } = await supabaseAdmin
        .from('assets')
        .select('id')
        .limit(1)
        .single();

      if (firstAsset) {
        await supabaseAdmin.from('predictive_alerts').insert({
          asset_id:       firstAsset.id,
          alert_type:     'warning',
          parameter_name: 'Auto-generación de OTs',
          value:          result.generated.length,
          is_acknowledged: false,
          // Reutilizamos el campo para la notificación del sistema
        });
      }
    }

    // ── 8. Log de la ejecución ─────────────────────────────────────
    console.log(`[AutoOTs] Completado: ${result.generated.length} generadas, ${result.skipped.length} omitidas, ${result.errors.length} errores`);

    return new Response(
      JSON.stringify({
        success:   true,
        dry_run:   isDryRun,
        summary: {
          generated: result.generated.length,
          skipped:   result.skipped.length,
          errors:    result.errors.length,
        },
        detail: result,
      }),
      { status: 200, headers: corsHeaders }
    );

  } catch (err) {
    console.error('[AutoOTs] Error fatal:', err);
    return new Response(
      JSON.stringify({ success: false, error: (err as Error).message }),
      { status: 500, headers: corsHeaders }
    );
  }
});

// ── Calcular próxima ejecución (siguiente día a las 06:00) ────────
function getNextRunDate(): string {
  const next = new Date();
  next.setDate(next.getDate() + 1);
  next.setHours(6, 0, 0, 0);
  return next.toISOString();
}

/* ================================================================
   COMANDOS PARA DESPLEGAR Y CONFIGURAR

   1. Instalar Supabase CLI:
      npm install -g supabase

   2. Inicializar en el proyecto:
      supabase init

   3. Linkear con tu proyecto:
      supabase link --project-ref TU_PROJECT_REF

   4. Crear la función:
      supabase functions new auto-generate-ots
      # Pegar este código en index.ts

   5. Desplegar:
      supabase functions deploy auto-generate-ots --no-verify-jwt

   6. Programar con cron (Dashboard → Edge Functions → Schedule):
      Cron expression: 0 6 * * *
      (Todos los días a las 6:00 AM UTC)

   7. Invocar manualmente (desde el dashboard admin):
      const { data } = await supabase.functions.invoke('auto-generate-ots', {
        body: { dry_run: true }  // ← probar sin crear OTs reales
      });
      console.log(data);

   8. Invocar con parámetros:
      body: { asset_type: 'COMPRESSOR' }  // Solo compresores
      body: { force_all: true }           // Ignorar últimas OTs
================================================================ */
