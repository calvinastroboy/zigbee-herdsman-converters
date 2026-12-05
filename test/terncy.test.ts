import {describe, expect, it} from "vitest";
import {definitions} from "../src/devices/terncy";
import {findByDevice, prepareDefinition} from "../src/index";
import type {Definition, Fz, Tz} from "../src/lib/types";
import {assertArray} from "../src/lib/utils";
import {mockDevice} from "./utils";

function getDefinition(model: string): Definition {
    const definition = definitions.find((candidate) => candidate.model === model);
    if (!definition) throw new Error(`Missing Terncy definition for ${model}`);
    return prepareDefinition(definition);
}

// Synthetic fixtures test the proposed profile, not hardware compatibility.
function dimmer(modelID: string, manufacturerName = "Xiaoyan") {
    return mockDevice({
        modelID,
        manufacturerName,
        endpoints: [{ID: 1, inputClusters: ["genBasic", "genOnOff", "genLevelCtrl", "lightingColorCtrl"]}],
    });
}

describe("Terncy DIM004 review profile", () => {
    it("matches DIM004 separately from DIM003 and requires the manufacturer", async () => {
        expect((await findByDevice(dimmer("DIM004")))?.model).toBe("DIM004");
        expect((await findByDevice(dimmer("DIM003")))?.model).toBe("DIM003");
        expect((await findByDevice(dimmer("DIM004", "Other")))?.model).not.toBe("DIM004");
    });

    it("adds DIM003 light configuration with DIM004-specific current limits", () => {
        const definition = getDefinition("DIM004");
        assertArray(definition.exposes);
        expect(definition.exposes).toHaveLength(7);
        for (const key of [
            "startup_depth_calibration",
            "color_temperature_range_min_kelvin",
            "color_temperature_range_max_kelvin",
            "color_temperature_io_reversed",
            "light_up_curve",
        ]) {
            expect(definition.toZigbee.some((converter) => converter.key?.includes(key))).toBe(true);
        }
        const light = definition.exposes.find((expose) => expose.type === "light");
        expect(light.type).toBe("light");
        expect(light.features.map((feature) => feature.property)).toEqual(["state", "brightness", "color_temp"]);
        // Inherited DIM003 range for review; this is not a DIM004 hardware measurement.
        expect(light.features.find((feature) => feature.property === "color_temp")).toMatchObject({
            value_min: 142,
            value_max: 625,
        });
        for (const key of ["color_temp_startup", "effect", "power_on_behavior"]) {
            expect(definition.toZigbee.some((converter) => converter.key?.includes(key))).toBe(false);
        }
    });

    it.each([
        ["genOnOff", {onOff: 1}, {state: "ON"}],
        ["genLevelCtrl", {currentLevel: 128}, {brightness: 128}],
        ["lightingColorCtrl", {colorTemperature: 300}, {color_temp: 300}],
    ])("decodes %s reports through the standard converters", (cluster, data, expected) => {
        const definition = getDefinition("DIM004");
        const device = dimmer("DIM004");
        const converter = definition.fromZigbee.find((candidate) => candidate.cluster === cluster && candidate.type.includes("attributeReport"));
        expect(converter).toBeDefined();
        const result = converter.convert(
            definition,
            {
                data,
                type: "attributeReport",
                cluster,
                endpoint: device.getEndpoint(1),
                device,
                meta: {rawData: Buffer.alloc(0)},
                groupID: 0,
                linkquality: 100,
            } as Fz.Message<"genOnOff" | "genLevelCtrl" | "lightingColorCtrl", undefined, "attributeReport">,
            () => {},
            {},
            {device, state: {}, deviceExposesChanged: () => {}},
        );
        expect(result).toMatchObject(expected);
    });

    it("configures standard reporting without proprietary writes", async () => {
        const device = dimmer("DIM004");
        const endpoint = device.getEndpoint(1);
        const coordinator = dimmer("coordinator").getEndpoint(1);
        const definition = getDefinition("DIM004");
        await definition.configure(device, coordinator, definition);

        for (const cluster of ["genOnOff", "genLevelCtrl", "lightingColorCtrl"]) {
            expect(endpoint.bind).toHaveBeenCalledWith(cluster, coordinator);
            expect(endpoint.configureReporting).toHaveBeenCalledWith(cluster, expect.any(Array));
        }
        expect(endpoint.command).not.toHaveBeenCalled();
        expect(endpoint.write).not.toHaveBeenCalled();
    });

    it("limits DIM004 current to the official app range, without writing a default", async () => {
        const definition = getDefinition("DIM004");
        assertArray(definition.exposes);
        expect(definition.exposes.find((expose) => expose.property === "rated_max_current_ma")).toMatchObject({
            value_min: 100,
            value_max: 1000,
            value_step: 10,
        });
        const device = dimmer("DIM004");
        const endpoint = device.getEndpoint(1);
        const converter = definition.toZigbee.find((candidate) => candidate.key?.includes("rated_max_current_ma"));
        expect(converter).toBeDefined();
        const meta = {state: {}, device, mapped: definition} as Parameters<NonNullable<Tz.Converter["convertSet"]>>[3];
        for (const value of [100, 1000]) {
            await converter.convertSet(endpoint, "rated_max_current_ma", value, meta);
            expect(endpoint.command).toHaveBeenLastCalledWith(
                "terncyDimmerPower",
                "powerCalibration",
                {mode: 0, current: value, reserved: 0},
                {manufacturerCode: 0x1228, disableDefaultResponse: false},
            );
        }
        endpoint.command.mockClear();
        for (const value of [99, 1001, 1188, 4950, 105, 100.1, Number.NaN, "", null, true]) {
            await expect(converter.convertSet(endpoint, "rated_max_current_ma", value, meta)).rejects.toThrow();
        }
        expect(endpoint.command).not.toHaveBeenCalled();
        expect(endpoint.write).not.toHaveBeenCalled();
    });

    it.each([
        ["startup_depth_calibration", 200, "command", "adjustStartLevel", {level: 200}],
        ["color_temperature_range_min_kelvin", 2000, "command", "setColorTempRange", {min: 143, max: 500}],
        ["color_temperature_io_reversed", true, "write", undefined, {xyRevertColorTempGpio: true}],
        ["light_up_curve", "slow_start", "write", undefined, {xyLightUpCurve: 2}],
    ])("encodes %s using the DIM003 protocol without scaling non-power values", async (key, value, operation, command, payload) => {
        const definition = getDefinition("DIM004");
        const device = dimmer("DIM004");
        const endpoint = device.getEndpoint(1);
        const converter = definition.toZigbee.find((candidate) => candidate.key?.includes(key));
        const meta = {state: {}, device, mapped: definition} as Parameters<NonNullable<Tz.Converter["convertSet"]>>[3];
        await converter.convertSet(endpoint, key, value, meta);
        const options = {manufacturerCode: 0x1228, disableDefaultResponse: false};
        if (operation === "command") {
            expect(endpoint.command).toHaveBeenCalledWith("terncyDimmerLightEffect", command, payload, options);
            expect(endpoint.write).not.toHaveBeenCalled();
        } else {
            expect(endpoint.write).toHaveBeenCalledWith("terncyDimmerLightEffect", payload, options);
            expect(endpoint.command).not.toHaveBeenCalled();
        }
    });

    it.each([
        ["startup_depth_calibration", -1],
        ["startup_depth_calibration", 5001],
        ["color_temperature_range_min_kelvin", 8000],
        ["color_temperature_range_max_kelvin", 1500],
        ["color_temperature_io_reversed", "invalid"],
        ["light_up_curve", "invalid"],
    ])("rejects invalid %s before any device write", async (key, value) => {
        const definition = getDefinition("DIM004");
        const device = dimmer("DIM004");
        const endpoint = device.getEndpoint(1);
        const converter = definition.toZigbee.find((candidate) => candidate.key?.includes(key as string));
        const meta = {state: {}, device, mapped: definition} as Parameters<NonNullable<Tz.Converter["convertSet"]>>[3];
        await expect(converter.convertSet(endpoint, key as string, value, meta)).rejects.toThrow();
        expect(endpoint.command).not.toHaveBeenCalled();
        expect(endpoint.write).not.toHaveBeenCalled();
    });

    it("rejects coerced numeric inputs and invalid cached temperature limits without writing", async () => {
        const definition = getDefinition("DIM004");
        const device = dimmer("DIM004");
        const endpoint = device.getEndpoint(1);
        for (const key of ["startup_depth_calibration", "color_temperature_range_min_kelvin"]) {
            const converter = definition.toZigbee.find((candidate) => candidate.key?.includes(key));
            for (const value of [null, "", false, true, [], 0.2]) {
                const meta = {state: {}, device, mapped: definition} as Parameters<NonNullable<Tz.Converter["convertSet"]>>[3];
                await expect(converter.convertSet(endpoint, key, value, meta)).rejects.toThrow();
            }
        }
        const converter = definition.toZigbee.find((candidate) => candidate.key?.includes("color_temperature_range_max_kelvin"));
        for (const value of [null, 0, Number.POSITIVE_INFINITY, "", false]) {
            const meta = {state: {color_temperature_range_min_kelvin: value}, device, mapped: definition} as Parameters<
                NonNullable<Tz.Converter["convertSet"]>
            >[3];
            await expect(converter.convertSet(endpoint, "color_temperature_range_max_kelvin", 7000, meta)).rejects.toThrow();
        }
        expect(endpoint.command).not.toHaveBeenCalled();
        expect(endpoint.write).not.toHaveBeenCalled();
    });

    it("preserves DIM003's existing proprietary controls", () => {
        const definition = getDefinition("DIM003");
        assertArray(definition.exposes);
        expect(definition.exposes.find((expose) => expose.property === "rated_max_current_ma")).toMatchObject({value_min: 120, value_max: 4950});
        expect(definition.toZigbee.some((converter) => converter.key?.includes("rated_max_current_ma"))).toBe(true);
        expect(definition.toZigbee.some((converter) => converter.key?.includes("light_up_curve"))).toBe(true);
    });
});

function resolvedExposes(definition: Definition) {
    const exposes = typeof definition.exposes === "function" ? definition.exposes({isDummyDevice: true}, {}) : (definition.exposes ?? []);
    assertArray(exposes);
    return exposes;
}

function endpointDevice(modelID: string, endpointIds: number[], inputClusters: string[]) {
    return mockDevice({
        modelID,
        manufacturerName: "Xiaoyan",
        endpoints: endpointIds.map((Id) => ({ID: Id, inputClusters})),
    });
}

function convertAttribute(
    definition: Definition,
    cluster: string,
    data: Record<string, unknown>,
    device = endpointDevice(definition.model, [1], ["genBinaryInput", "genOnOff", "genPowerCfg"]),
    endpointId = 1,
) {
    const converter = definition.fromZigbee.find((candidate) => candidate.cluster === cluster && candidate.type.includes("attributeReport"));
    expect(converter).toBeDefined();
    return converter.convert(
        definition,
        {
            data,
            type: "attributeReport",
            cluster,
            endpoint: device.getEndpoint(endpointId),
            device,
            meta: {rawData: Buffer.alloc(0)},
            groupID: 0,
            linkquality: 100,
        } as Fz.Message<"genBinaryInput" | "manuSpecificClusterAduroSmart", undefined, "attributeReport">,
        () => {},
        {},
        {device, state: {}, deviceExposesChanged: () => {}},
    );
}

function convertRaw(definition: Definition, data: number[], endpointId = 1) {
    const device = endpointDevice(definition.model, [1, 2, 3, 4], ["genOnOff"]);
    const converter = definition.fromZigbee.find((candidate) => candidate.cluster === "manuSpecificClusterAduroSmart" && candidate.type === "raw");
    expect(converter).toBeDefined();
    return converter.convert(
        definition,
        {
            data,
            type: "raw",
            cluster: "manuSpecificClusterAduroSmart",
            endpoint: device.getEndpoint(endpointId),
            device,
            meta: {rawData: Buffer.from(data)},
            groupID: 0,
            linkquality: 100,
        } as Fz.Message<"manuSpecificClusterAduroSmart", undefined, "raw">,
        () => {},
        {},
        {device, state: {}, deviceExposesChanged: () => {}},
    );
}

describe("Terncy review fixes", () => {
    it.each([
        ["TERNCY-WS01-S2", 2, "l2"],
        ["TERNCY-WS07-D3", 2, "l2"],
    ])("decodes %s operation_mode from 0/1 and boolean reports on %s", (model, endpointId, endpointName) => {
        const definition = getDefinition(model);
        const device = endpointDevice(model, [1, 2, 3], ["genOnOff"]);
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgSwPureInput: 0}, device, endpointId)).toEqual({
            [`operation_mode_${endpointName}`]: "control_relay",
        });
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgSwPureInput: 1}, device, endpointId)).toEqual({
            [`operation_mode_${endpointName}`]: "wireless",
        });
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgSwPureInput: false}, device, endpointId)).toEqual({
            [`operation_mode_${endpointName}`]: "control_relay",
        });
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgSwPureInput: true}, device, endpointId)).toEqual({
            [`operation_mode_${endpointName}`]: "wireless",
        });
    });

    it("exposes SD01 battery with percentage reporting and without a direction property", async () => {
        const definition = getDefinition("TERNCY-SD01");
        const properties = resolvedExposes(definition).map((expose) => expose.property);
        expect(properties).toContain("battery");
        expect(properties).not.toContain("direction");
        expect(definition.meta?.battery?.dontDividePercentage).toBe(true);
        const device = endpointDevice("TERNCY-SD01", [1], ["genPowerCfg"]);
        const endpoint = device.getEndpoint(1);
        await definition.configure(device, endpointDevice("coordinator", [1], ["genPowerCfg"]).getEndpoint(1), definition);
        expect(endpoint.bind).toHaveBeenCalledWith("genPowerCfg", expect.anything());
        expect(endpoint.configureReporting).toHaveBeenCalledWith(
            "genPowerCfg",
            expect.arrayContaining([expect.objectContaining({attribute: "batteryPercentageRemaining"})]),
        );
    });

    it.each([
        ["TERNCY-WS01-S1", ["l1"]],
        ["TERNCY-WS01-D1", ["l1"]],
        ["TERNCY-WS01-S2", ["l1", "l2"]],
        ["TERNCY-WS01-D3", ["l1", "l2", "l3"]],
        ["TERNCY-WS01-S4", ["l1", "l2", "l3", "l4"]],
    ])("limits %s actions to %j", (model, endpoints) => {
        const definition = getDefinition(model);
        const action = resolvedExposes(definition).find((expose) => expose.property === "action");
        const values = (action as {values: string[]}).values;
        const base = ["single", "double", "triple", "quadruple", "5_click", "6_click", "7_click", "hold", "release"];
        expect(values).toEqual(endpoints.flatMap((endpoint) => base.map((name) => `${name}_${endpoint}`)));
    });

    it("ignores short WS07 click and hold frames instead of publishing NaN", () => {
        const definition = getDefinition("TERNCY-WS07-D3");
        const header = [0x0d, 0x28, 0x12, 0x00];
        expect(convertRaw(definition, [...header, 0x00, 0x00])).toBeUndefined();
        expect(convertRaw(definition, [...header, 0x00, 0x00, 0x01], 2)).toEqual({action: "single_l2"});
        expect(convertRaw(definition, [...header, 0x29, 0x02, 0x00])).toBeUndefined();
        expect(convertRaw(definition, [...header, 0x29, 0x02, 0x00, 0x10, 0x01], 3)).toEqual({
            action: "hold_l3",
            action_duration: 0x0110,
        });
    });
});

function configExposeSnapshot(definition: Definition) {
    return resolvedExposes(definition)
        .filter((expose) => expose.type !== "light")
        .map((expose) =>
            JSON.parse(
                JSON.stringify({
                    property: expose.property,
                    access: expose.access,
                    description: expose.description,
                    category: expose.category,
                    unit: expose.unit,
                    value_min: expose.value_min,
                    value_max: expose.value_max,
                    value_step: expose.value_step,
                    value_on: "value_on" in expose ? expose.value_on : undefined,
                    value_off: "value_off" in expose ? expose.value_off : undefined,
                    values: expose.values,
                }),
            ),
        );
}

const dim003ConfigSnapshot = [
    {
        property: "rated_max_current_ma",
        access: 3,
        description: "Rated maximum current limit; setting may apply after a short delay",
        unit: "mA",
        value_min: 120,
        value_max: 4950,
        value_step: 1,
        category: "config",
    },
    {
        property: "startup_depth_calibration",
        access: 3,
        description: "Xiaoyan startup depth calibration",
        value_min: 0,
        value_max: 5000,
        value_step: 1,
        category: "config",
    },
    {
        property: "color_temperature_range_min_kelvin",
        access: 3,
        description: "Warmest color temperature limit",
        unit: "K",
        value_min: 1000,
        value_max: 10000,
        value_step: 1,
        category: "config",
    },
    {
        property: "color_temperature_range_max_kelvin",
        access: 3,
        description: "Coolest color temperature limit",
        unit: "K",
        value_min: 1000,
        value_max: 10000,
        value_step: 1,
        category: "config",
    },
    {
        property: "color_temperature_io_reversed",
        access: 3,
        description: "Reverse the cool and warm white output IO mapping",
        value_on: true,
        value_off: false,
        category: "config",
    },
    {
        property: "light_up_curve",
        access: 3,
        description: "Light-up curve",
        values: ["fast_start", "uniform", "slow_start"],
        category: "config",
    },
];

describe("Terncy DIM read-back", () => {
    it("matches DIM002 only with the Xiaoyan manufacturer", async () => {
        expect((await findByDevice(dimmer("DIM002")))?.model).toBe("DIM002");
        expect((await findByDevice(dimmer("DIM002", "Other")))?.model).not.toBe("DIM002");
    });

    it("keeps DIM002, DIM003 and DIM004 config exposes byte-identical to the pre-read-back list", () => {
        for (const model of ["DIM002", "DIM003"]) {
            const snapshot = configExposeSnapshot(getDefinition(model));
            expect(snapshot).toEqual(dim003ConfigSnapshot);
            const light = resolvedExposes(getDefinition(model)).find((expose) => expose.type === "light");
            expect(light.features.map((feature) => feature.property)).toEqual(["state", "brightness", "color_temp"]);
            expect(light.features.find((feature) => feature.property === "color_temp")).toMatchObject({value_min: 142, value_max: 625});
        }
        const dim004 = configExposeSnapshot(getDefinition("DIM004"));
        expect(dim004.map((expose) => expose.property)).toEqual(dim003ConfigSnapshot.map((expose) => expose.property));
        expect(dim004.find((expose) => expose.property === "rated_max_current_ma")).toMatchObject({
            value_min: 100,
            value_max: 1000,
            value_step: 10,
            description: "Maximum current limit from the DIM004 app range; must match the LED load rating, not just its power",
        });
        expect(dim004.find((expose) => expose.property === "light_up_curve")?.description).toBe(
            "Light-up curve; requires DIM004 firmware version 208 or newer",
        );
    });

    it("maps rated current and reversed IO without requiring a light-up curve", () => {
        const definition = getDefinition("DIM003");
        expect(convertAttribute(definition, "terncyDimmerLightEffect", {xyRatedCurrent: 510})).toEqual({rated_max_current_ma: 510});
        expect(convertAttribute(definition, "terncyDimmerLightEffect", {xyRevertColorTempGpio: 1})).toEqual({color_temperature_io_reversed: true});
        expect(convertAttribute(definition, "terncyDimmerLightEffect", {xyRevertColorTempGpio: false})).toEqual({
            color_temperature_io_reversed: false,
        });
        expect(convertAttribute(definition, "terncyDimmerLightEffect", {xyLightUpCurve: 2, xyRevertColorTempGpio: true})).toEqual({
            light_up_curve: "slow_start",
            color_temperature_io_reversed: true,
        });
    });

    it("maps xyMinLevel to startup depth on DIM003 only", () => {
        expect(convertAttribute(getDefinition("DIM003"), "terncyDimmerLightEffect", {xyMinLevel: 2000})).toEqual({startup_depth_calibration: 2000});
        expect(convertAttribute(getDefinition("DIM002"), "terncyDimmerLightEffect", {xyMinLevel: 65})).toBeUndefined();
        expect(convertAttribute(getDefinition("DIM004"), "terncyDimmerLightEffect", {xyMinLevel: 65})).toBeUndefined();
    });

    it("reads FCCD attributes with manufacturer code 0x1228", async () => {
        const cases = [
            ["DIM003", "rated_max_current_ma", "xyRatedCurrent"],
            ["DIM002", "rated_max_current_ma", "xyRatedCurrent"],
            ["DIM004", "rated_max_current_ma", "xyRatedCurrent"],
            ["DIM003", "color_temperature_io_reversed", "xyRevertColorTempGpio"],
            ["DIM003", "light_up_curve", "xyLightUpCurve"],
            ["DIM003", "startup_depth_calibration", "xyMinLevel"],
        ] as const;
        for (const [model, key, attribute] of cases) {
            const definition = getDefinition(model);
            const device = dimmer(model);
            const endpoint = device.getEndpoint(1);
            const converter = definition.toZigbee.find((candidate) => candidate.key?.includes(key));
            expect(converter?.convertGet).toBeTypeOf("function");
            await converter.convertGet(endpoint, key, {} as Parameters<NonNullable<Tz.Converter["convertGet"]>>[2]);
            expect(endpoint.read).toHaveBeenLastCalledWith("terncyDimmerLightEffect", [attribute], {manufacturerCode: 0x1228});
        }
        for (const model of ["DIM002", "DIM004"]) {
            const converter = getDefinition(model).toZigbee.find((candidate) => candidate.key?.includes("startup_depth_calibration"));
            expect(converter?.convertGet).toBeUndefined();
        }
    });
});

const CLICK_ACTIONS = ["single", "double", "triple", "quadruple", "5_click", "6_click", "7_click", "hold", "release"];

async function expectWallSwitch(model: string, relays: string[], keys: string[] = []) {
    const found = await findByDevice(mockDevice({modelID: model, endpoints: [{ID: 1, inputClusters: ["genOnOff"]}]}));
    expect(found?.model).toBe(model);
    const definition = getDefinition(model);
    const properties = resolvedExposes(definition).flatMap((expose) => [
        expose.property,
        ...(expose.features?.map((feature) => feature.property) ?? []),
    ]);
    for (const endpoint of relays) {
        expect(properties).toEqual(
            expect.arrayContaining([
                `state_${endpoint}`,
                `operation_mode_${endpoint}`,
                `wireless_led_status_${endpoint}`,
                `led_feedback_mode_${endpoint}`,
                `disable_relay_${endpoint}`,
                `relay_state_when_disabled_${endpoint}`,
            ]),
        );
    }
    for (const endpoint of keys) {
        expect(properties).not.toContain(`state_${endpoint}`);
        expect(properties).not.toContain(`operation_mode_${endpoint}`);
        expect(properties).not.toContain(`disable_relay_${endpoint}`);
    }
    const action = resolvedExposes(definition).find((expose) => expose.property === "action");
    expect((action as {values: string[]}).values).toEqual(
        [...relays, ...keys].flatMap((endpoint) => CLICK_ACTIONS.map((name) => `${name}_${endpoint}`)),
    );
    const onOff = definition.toZigbee.find((converter) => converter.key?.[0] === "state" && converter.endpoints);
    expect(onOff?.endpoints).toEqual(relays);
    return definition;
}

describe("Terncy WS02", () => {
    it("matches every WS02 model", async () => {
        await expectWallSwitch("TERNCY-WS02-D1", ["l1"]);
        await expectWallSwitch("TERNCY-WS02-D2", ["l1", "l2"]);
        await expectWallSwitch("TERNCY-WS02-D4", ["l1", "l2", "l3", "l4"]);
        await expectWallSwitch("TERNCY-WS02-S1", ["l1"]);
        await expectWallSwitch("TERNCY-WS02-S2", ["l1", "l2"]);
        await expectWallSwitch("TERNCY-WS02-S4", ["l1", "l2", "l3", "l4"]);
    });

    it("describes neutral and no-neutral gangs", () => {
        expect(getDefinition("TERNCY-WS02-D1").description).toBe("1-gang neutral wall switch");
        expect(getDefinition("TERNCY-WS02-D4").description).toBe("4-gang neutral wall switch");
        expect(getDefinition("TERNCY-WS02-S2").description).toBe("2-gang no-neutral wall switch");
    });
});

describe("Terncy WS04", () => {
    it("matches every WS04 model", async () => {
        await expectWallSwitch("TERNCY-WS04-D1", ["l1"]);
        await expectWallSwitch("TERNCY-WS04-D2", ["l1", "l2"]);
        await expectWallSwitch("TERNCY-WS04-D3", ["l1", "l2", "l3"]);
        await expectWallSwitch("TERNCY-WS04-S1", ["l1"]);
        await expectWallSwitch("TERNCY-WS04-S2", ["l1", "l2"]);
        await expectWallSwitch("TERNCY-WS04-S3", ["l1", "l2", "l3"]);
    });

    it("describes neutral and no-neutral gangs", () => {
        expect(getDefinition("TERNCY-WS04-D1").description).toBe("1-gang neutral wall switch");
        expect(getDefinition("TERNCY-WS04-D3").description).toBe("3-gang neutral wall switch");
        expect(getDefinition("TERNCY-WS04-S2").description).toBe("2-gang no-neutral wall switch");
    });
});

describe("Terncy WS01-AU and WS09", () => {
    it("matches AU models with the WS01 converter pair and WS09 with WS07", async () => {
        await expectWallSwitch("TERNCY-WS01-AU-D1", ["l1"]);
        await expectWallSwitch("TERNCY-WS01-AU-D2", ["l1", "l2"]);
        await expectWallSwitch("TERNCY-WS01-AU-D3", ["l1", "l2", "l3"]);
        await expectWallSwitch("TERNCY-WS09-D1", ["l1"]);
        await expectWallSwitch("TERNCY-WS09-D2", ["l1", "l2"]);
        await expectWallSwitch("TERNCY-WS09-D3", ["l1", "l2", "l3"]);
        const click = [0x0d, 0x28, 0x12, 0x00, 0x00, 0x00, 0x01];
        expect(convertRaw(getDefinition("TERNCY-WS01-AU-D1"), click, 4)).toEqual({action: "single_l4"});
        expect(convertRaw(getDefinition("TERNCY-WS09-D1"), click, 4)).toBeUndefined();
        expect(convertRaw(getDefinition("TERNCY-WS09-D1"), click, 1)).toEqual({action: "single_l1"});
        expect(getDefinition("TERNCY-WS01-AU-D2").description).toBe("2-gang neutral wall switch");
        expect(getDefinition("TERNCY-WS09-D3").description).toBe("3-gang neutral wall switch");
    });
});

describe("Terncy WS03", () => {
    it("matches relay and key-only endpoints", async () => {
        await expectWallSwitch("TERNCY-WS03-D1", ["l1"], ["l2", "l3"]);
        await expectWallSwitch("TERNCY-WS03-D2", ["l1", "l2"], ["l3"]);
        await expectWallSwitch("TERNCY-WS03-D3", ["l1", "l2", "l3"]);
        await expectWallSwitch("TERNCY-WS03-S1", ["l1"], ["l2", "l3"]);
        await expectWallSwitch("TERNCY-WS03-S2", ["l1", "l2"], ["l3"]);
        await expectWallSwitch("TERNCY-WS03-S3", ["l1", "l2", "l3"]);
        expect(getDefinition("TERNCY-WS03-D1").description).toBe("3-key neutral wall switch (1 relay)");
        expect(getDefinition("TERNCY-WS03-D2").description).toBe("3-key neutral wall switch (2 relay)");
        expect(getDefinition("TERNCY-WS03-S3").description).toBe("3-gang no-neutral wall switch");
    });
});

describe("Terncy WS07 variants", () => {
    it("matches D1, D2, S1, S2 and S3 without duplicating D3", async () => {
        await expectWallSwitch("TERNCY-WS07-D1", ["l1"], ["l2"]);
        await expectWallSwitch("TERNCY-WS07-D2", ["l1", "l2"]);
        await expectWallSwitch("TERNCY-WS07-S1", ["l1"], ["l2"]);
        await expectWallSwitch("TERNCY-WS07-S2", ["l1", "l2"]);
        await expectWallSwitch("TERNCY-WS07-S3", ["l1", "l2", "l3"]);
        expect(definitions.filter((candidate) => candidate.model === "TERNCY-WS07-D3")).toHaveLength(1);
        expect(getDefinition("TERNCY-WS07-D1").description).toBe("2-key neutral wall switch (1 relay)");
        expect(getDefinition("TERNCY-WS07-D2").description).toBe("2-gang neutral wall switch");
        expect(getDefinition("TERNCY-WS07-S3").description).toBe("3-gang no-neutral wall switch");
    });
});

function colorTempBounds(model: string) {
    const light = resolvedExposes(getDefinition(model)).find((expose) => expose.type === "light");
    const feature = light.features.find((item) => item.property === "color_temp");
    return {min: feature.value_min, max: feature.value_max};
}

describe("Terncy A6 lights", () => {
    it("matches template lights only with manufacturer Xiaoyan", async () => {
        for (const model of ["DL002", "CL002", "CL004", "ML001"]) {
            expect((await findByDevice(dimmer(model)))?.model).toBe(model);
            expect((await findByDevice(dimmer(model, "Other")))?.model).not.toBe(model);
        }
        expect((await findByDevice(dimmer("TERNCY-LT01", "Other")))?.model).toBe("TERNCY-LT01");
        expect((await findByDevice(dimmer("TERNCY-LT02")))?.model).toBe("TERNCY-LT02");
    });

    it("uses template mired ranges and withholds current calibration", () => {
        expect(colorTempBounds("DL002")).toEqual({min: 151, max: 500});
        expect(colorTempBounds("CL002")).toEqual({min: 153, max: 357});
        expect(colorTempBounds("CL004")).toEqual({min: 153, max: 370});
        expect(colorTempBounds("ML001")).toEqual({min: 156, max: 400});
        expect(colorTempBounds("TERNCY-LT01")).toEqual({min: 150, max: 500});
        for (const model of ["DL002", "CL002", "CL004", "ML001", "TERNCY-LT01", "TERNCY-LT02"]) {
            const properties = resolvedExposes(getDefinition(model)).map((expose) => expose.property);
            expect(properties).not.toContain("rated_max_current_ma");
            expect(properties).not.toContain("startup_depth_calibration");
            expect(properties).not.toContain("color_temperature_range_min_kelvin");
        }
        expect(resolvedExposes(getDefinition("CL004")).map((expose) => expose.property)).toEqual(
            expect.arrayContaining(["color_temperature_io_reversed", "light_up_curve"]),
        );
        expect(resolvedExposes(getDefinition("DL002")).map((expose) => expose.property)).not.toContain("light_up_curve");
        const lt02 = resolvedExposes(getDefinition("TERNCY-LT02")).find((expose) => expose.type === "light");
        expect(lt02.features.map((feature) => feature.property)).toEqual(["state", "brightness"]);
    });

    it("writes CL004 light-up curve with manufacturer code 0x1228", async () => {
        const definition = getDefinition("CL004");
        const device = dimmer("CL004");
        const endpoint = device.getEndpoint(1);
        const converter = definition.toZigbee.find((candidate) => candidate.key?.includes("light_up_curve"));
        const meta = {state: {}, device, mapped: definition} as Parameters<NonNullable<Tz.Converter["convertSet"]>>[3];
        await converter.convertSet(endpoint, "light_up_curve", "uniform", meta);
        expect(endpoint.write).toHaveBeenCalledWith(
            "terncyDimmerLightEffect",
            {xyLightUpCurve: 1},
            {manufacturerCode: 0x1228, disableDefaultResponse: false},
        );
    });
});

describe("Terncy A7 lights", () => {
    it("matches every model only with manufacturer Xiaoyan", async () => {
        for (const model of ["DIM001", "MT001", "MT003", "TWJH1", "ING7W01", "ING9W01", "LB001"]) {
            expect((await findByDevice(dimmer(model)))?.model).toBe(model);
            expect((await findByDevice(dimmer(model, "Other")))?.model).not.toBe(model);
            const properties = resolvedExposes(getDefinition(model)).map((expose) => expose.property);
            expect(properties).toEqual(expect.arrayContaining(["color_temperature_io_reversed", "light_up_curve"]));
            expect(properties).not.toContain("rated_max_current_ma");
            expect(properties).not.toContain("startup_depth_calibration");
        }
        expect(colorTempBounds("DIM001")).toEqual({min: 100, max: 500});
        expect(colorTempBounds("MT001")).toEqual({min: 142, max: 625});
        expect(colorTempBounds("MT003")).toEqual({min: 166, max: 370});
        expect(colorTempBounds("TWJH1")).toEqual({min: 142, max: 625});
        expect(colorTempBounds("ING7W01")).toEqual({min: 153, max: 370});
        expect(colorTempBounds("ING9W01")).toEqual({min: 153, max: 370});
        expect(colorTempBounds("LB001")).toEqual({min: 153, max: 370});
        expect(getDefinition("ING7W01").description).toBe("Color temperature light");
        expect(getDefinition("LB001").description).toBe("Color temperature bulb");
    });
});

describe("Terncy SK01", () => {
    it("matches by modelID and reuses the SD01 knob converters", async () => {
        const found = await findByDevice(mockDevice({modelID: "TERNCY-SK01", endpoints: [{ID: 1, inputClusters: ["genPowerCfg"]}]}));
        expect(found?.model).toBe("TERNCY-SK01");
        const sk01 = getDefinition("TERNCY-SK01");
        const sd01 = getDefinition("TERNCY-SD01");
        expect(sk01.description).toBe("Knob dimmer (SK01)");
        expect(sd01.description).toBe("Knob smart dimmer");
        expect(sk01.ota).toBe(true);
        expect(sd01.ota).toBe(true);
        expect(resolvedExposes(sk01).map((expose) => expose.property)).toEqual(resolvedExposes(sd01).map((expose) => expose.property));
        expect(convertAttribute(sk01, "manuSpecificClusterAduroSmart", {terncyRotation: 24})).toEqual({
            action: "rotate",
            action_direction: "clockwise",
            action_number: 2,
        });
        expect(convertAttribute(sk01, "manuSpecificClusterAduroSmart", {terncyRotation: -12})).toEqual({
            action: "rotate",
            action_direction: "counterclockwise",
            action_number: 1,
        });
    });
});

describe("Terncy relay disable", () => {
    const relayModels: [string, number][] = [
        ["TERNCY-WS01-S1", 1],
        ["TERNCY-WS01-S2", 2],
        ["TERNCY-WS01-S3", 3],
        ["TERNCY-WS01-S4", 4],
        ["TERNCY-WS01-D1", 1],
        ["TERNCY-WS01-D2", 2],
        ["TERNCY-WS01-D3", 3],
        ["TERNCY-WS01-D4", 4],
        ["TERNCY-WS07-D3", 3],
    ];

    it.each(relayModels)("%s exposes operation, LED and relay-disable controls on %i endpoints", (model, relayCount) => {
        const definition = getDefinition(model);
        const properties = resolvedExposes(definition).map((expose) => expose.property);
        for (let index = 1; index <= relayCount; index++) {
            expect(properties).toEqual(
                expect.arrayContaining([
                    `operation_mode_l${index}`,
                    `wireless_led_status_l${index}`,
                    `led_feedback_mode_l${index}`,
                    `disable_relay_l${index}`,
                    `relay_state_when_disabled_l${index}`,
                ]),
            );
        }
        expect(properties).not.toContain(`disable_relay_l${relayCount + 1}`);
        const feedback = resolvedExposes(definition).find((expose) => expose.property === "led_feedback_mode_l1");
        expect((feedback as {values: string[]}).values).toEqual(["positive", "negative"]);
    });

    it.each(["TERNCY-WS01-S2", "TERNCY-WS07-D3"])("maps disable_relay and relay_state_when_disabled on %s", (model) => {
        const definition = getDefinition(model);
        const device = endpointDevice(model, [1, 2, 3], ["genOnOff"]);
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgDisableRelay: true}, device, 2)).toEqual({disable_relay_l2: true});
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgDisableRelay: 0}, device, 2)).toEqual({disable_relay_l2: false});
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgDisabledRelayStatus: 1}, device, 2)).toEqual({
            relay_state_when_disabled_l2: "always_on",
        });
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgDisabledRelayStatus: 0}, device, 1)).toEqual({
            relay_state_when_disabled_l1: "always_off",
        });
        expect(convertAttribute(definition, "manuSpecificClusterAduroSmart", {cfgDisabledRelayStatus: 5}, device, 2)).toBeUndefined();
    });

    it("writes disable_relay_l2 with manufacturer options and rejects a mismatched read-back", async () => {
        const definition = getDefinition("TERNCY-WS01-S2");
        const device = endpointDevice("TERNCY-WS01-S2", [1, 2], ["genOnOff"]);
        const endpoint = device.getEndpoint(2);
        const converter = definition.toZigbee.find((candidate) => candidate.key?.includes("disable_relay"));
        const meta = {state: {}, device, mapped: definition} as Parameters<NonNullable<Tz.Converter["convertSet"]>>[3];
        const writeOptions = {manufacturerCode: 0x1228, disableDefaultResponse: false, srcEndpoint: 110};
        endpoint.read.mockImplementation(async () => ({cfgDisableRelay: true}));
        await expect(converter.convertSet(endpoint, "disable_relay_l2", true, meta)).resolves.toEqual({state: {disable_relay_l2: true}});
        expect(endpoint.write).toHaveBeenCalledWith("manuSpecificClusterAduroSmart", {cfgDisableRelay: true}, writeOptions);
        expect(endpoint.read).toHaveBeenCalledWith("manuSpecificClusterAduroSmart", ["cfgDisableRelay"], {manufacturerCode: 0x1228});

        endpoint.read.mockImplementation(async () => ({cfgDisableRelay: false}));
        await expect(converter.convertSet(endpoint, "disable_relay_l2", true, meta)).rejects.toThrow("device did not apply disable_relay_l2");

        const relay = definition.toZigbee.find((candidate) => candidate.key?.includes("relay_state_when_disabled"));
        endpoint.read.mockImplementation(async () => ({cfgDisabledRelayStatus: 0}));
        await expect(relay.convertSet(endpoint, "relay_state_when_disabled_l2", "always_on", meta)).rejects.toThrow(
            "device did not apply relay_state_when_disabled_l2",
        );
        expect(endpoint.write).toHaveBeenLastCalledWith("manuSpecificClusterAduroSmart", {cfgDisabledRelayStatus: 1}, writeOptions);

        endpoint.read.mockImplementation(async () => ({cfgDisabledRelayStatus: 1}));
        await expect(relay.convertSet(endpoint, "relay_state_when_disabled_l2", "always_on", meta)).resolves.toEqual({
            state: {relay_state_when_disabled_l2: "always_on"},
        });

        const feedback = definition.toZigbee.find((candidate) => candidate.key?.includes("led_feedback_mode"));
        await feedback.convertGet(endpoint, "led_feedback_mode_l2", meta);
        expect(endpoint.read).toHaveBeenLastCalledWith("manuSpecificClusterAduroSmart", ["cfgButtonLedPolarity"], {manufacturerCode: 0x1228});
    });
});

describe("Terncy review fixes", () => {
    it("configures LS01 onOff reporting after bind", async () => {
        const definition = getDefinition("TERNCY-LS01");
        const device = endpointDevice("TERNCY-LS01", [1], ["genOnOff"]);
        const endpoint = device.getEndpoint(1);
        const coordinator = endpointDevice("coordinator", [1], ["genOnOff"]).getEndpoint(1);
        await definition.configure(device, coordinator, definition);
        expect(endpoint.bind).toHaveBeenCalledWith("genOnOff", coordinator);
        expect(endpoint.configureReporting).toHaveBeenCalledWith("genOnOff", [
            {attribute: "onOff", minimumReportInterval: 0, maximumReportInterval: 3600, reportableChange: 0},
        ]);
    });
});
