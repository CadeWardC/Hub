// ========================================
// LOCAL STORAGE
// Plans and lift maxes are kept on this device in localStorage
// (`smolov.v1`: { lift_maxes: [], smolov_plans: [] }).
// Exposes the same async surface the app always used:
// LiftMaxesAPI and SmolovPlansAPI.
// ========================================
const SMOLOV_STORE_KEY = "smolov.v1";

const SmolovStore = {
    read() {
        let data = null;
        try {
            data = JSON.parse(localStorage.getItem(SMOLOV_STORE_KEY));
        } catch (e) {
            console.error("Saved Smolov data could not be read:", e);
        }
        if (!data || typeof data !== "object") data = {};
        if (!Array.isArray(data.lift_maxes)) data.lift_maxes = [];
        if (!Array.isArray(data.smolov_plans)) data.smolov_plans = [];
        return data;
    },

    // Returns false when the browser refuses the write (private mode, full storage).
    write(data) {
        try {
            localStorage.setItem(SMOLOV_STORE_KEY, JSON.stringify(data));
            return true;
        } catch (e) {
            console.error("Smolov data could not be saved:", e);
            return false;
        }
    },

    newId() {
        return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    },

    byDate(rows) {
        return rows.slice().sort((a, b) => new Date(a.date_created) - new Date(b.date_created));
    },

    insert(table, fields) {
        const data = this.read();
        const row = Object.assign({ id: this.newId(), date_created: new Date().toISOString() }, fields);
        data[table].push(row);
        if (!this.write(data)) return { error: true, message: "Could not save on this device." };
        return { data: row };
    },

    patch(table, id, fields) {
        const data = this.read();
        const row = data[table].find((r) => r.id === id);
        if (!row) return { error: true, status: 404, message: "Not found." };
        Object.assign(row, fields);
        if (!this.write(data)) return { error: true, message: "Could not save on this device." };
        return { data: row };
    },

    remove(table, id) {
        const data = this.read();
        data[table] = data[table].filter((r) => r.id !== id);
        if (!this.write(data)) return { error: true, message: "Could not save on this device." };
        return [];
    }
};

// ==================== LIFT MAXES ====================
const LiftMaxesAPI = {
    // Get all lift maxes (oldest first; the chart sorts by date itself)
    async getAll() {
        return SmolovStore.byDate(SmolovStore.read().lift_maxes);
    },

    // Create a new lift max -> { data: row }
    async create({ lift_name, weight }) {
        return SmolovStore.insert("lift_maxes", { lift_name, weight: parseInt(weight) });
    },

    // Update a lift max -> { data: row }
    async update(id, { lift_name, weight }) {
        const fields = {};
        if (lift_name !== undefined) fields.lift_name = lift_name;
        if (weight !== undefined) fields.weight = parseInt(weight);
        return SmolovStore.patch("lift_maxes", id, fields);
    },

    // Delete a lift max
    async delete(id) {
        return SmolovStore.remove("lift_maxes", id);
    }
};

// ==================== SMOLOV PLANS ====================
const SMOLOV_PLAN_INTS = ["one_rm", "w2_inc", "w3_inc", "streak", "completed_days"];

const SmolovPlansAPI = {
    // Get all plans
    async getAll() {
        return SmolovStore.byDate(SmolovStore.read().smolov_plans);
    },

    // Get plan by lift name -> row or null
    async getByLift(lift_name) {
        return SmolovStore.read().smolov_plans.find((p) => p.lift_name === lift_name) || null;
    },

    // Create a new plan -> { data: row }
    async create({ lift_name, one_rm, w2_inc = 10, w3_inc = 20, completed_days = 0, streak = 0, last_completed_date = null }) {
        return SmolovStore.insert("smolov_plans", {
            lift_name,
            one_rm: parseInt(one_rm),
            w2_inc: parseInt(w2_inc),
            w3_inc: parseInt(w3_inc),
            completed_days: parseInt(completed_days),
            streak: parseInt(streak),
            last_completed_date
        });
    },

    // Update a plan -> { data: row }
    async update(id, fields) {
        const clean = {};
        for (const [key, val] of Object.entries(fields)) {
            if (val === undefined) continue;
            clean[key] = SMOLOV_PLAN_INTS.includes(key) ? parseInt(val) : val;
        }
        return SmolovStore.patch("smolov_plans", id, clean);
    },

    // Mark a day complete (increments completed_days, updates streak)
    async markDayComplete(id, { completed_days, streak, last_completed_date }) {
        return this.update(id, { completed_days, streak, last_completed_date });
    },

    // Delete a plan
    async delete(id) {
        return SmolovStore.remove("smolov_plans", id);
    }
};
