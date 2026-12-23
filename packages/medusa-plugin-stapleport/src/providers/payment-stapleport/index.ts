import { ModuleProvider, Modules } from "@medusajs/framework/utils";
import { StapleportPayment } from "./service";

export default ModuleProvider(Modules.PAYMENT, {
    services: [StapleportPayment]
});
