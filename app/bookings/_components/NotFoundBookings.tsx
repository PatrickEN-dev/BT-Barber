import Link from "next/link";

import ErrorMessage from "@/app/_components/errors/ErrorMessage";

const NoBookingsMessage = () => (
  <section className="px-4">
    <ErrorMessage firstMessage={"Ops! Parece que você ainda não possui nenhum agendamento."} />
    <p className="mt-4 text-center">
      Que tal agendar um corte de cabelo ou barba com um de nossos barbeiros incríveis?
    </p>
    <p className="mt-2 text-center">Explorar os serviços disponíveis:</p>
    <div className="flex justify-center text-center">
      <Link href="/" className="font-semibold text-accent hover:underline">
        Encontre um barbeiro
      </Link>
    </div>
  </section>
);

export default NoBookingsMessage;
